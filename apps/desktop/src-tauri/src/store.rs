//! Writing files back to disk atomically.

use std::io::{self, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

/// Write through a temporary file in the same directory and rename over the
/// target. A plain write truncates first, so an interrupted one leaves the
/// target empty.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    // Unique per write: two windows can write the same file at once, and a
    // shared temporary name would let one truncate the other's half-written
    // copy before the rename.
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let tmp = path.with_extension(format!(
        "{}.{}-{}.tmp",
        path.extension().and_then(|e| e.to_str()).unwrap_or(""),
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    {
        let mut file = std::fs::File::create(&tmp)?;
        file.write_all(bytes)?;
        // Rename is atomic, but only guarantees the new name points at
        // whatever made it to disk.
        file.sync_all()?;
    }
    std::fs::rename(&tmp, path)?;
    // Syncing the directory is what makes the rename itself survive a crash.
    // Best effort: a filesystem that refuses this is not a reason to report
    // the write as failed when the data is already there.
    if let Some(dir) = path.parent() {
        if let Ok(handle) = std::fs::File::open(dir) {
            let _ = handle.sync_all();
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::{Arc, Barrier};

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            static COUNTER: AtomicU64 = AtomicU64::new(0);
            let dir = std::env::temp_dir().join(format!(
                "jogpad-write-{label}-{}-{}",
                std::process::id(),
                COUNTER.fetch_add(1, Ordering::Relaxed)
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn tmp_leftovers(dir: &Path) -> usize {
        std::fs::read_dir(dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.path().extension().is_some_and(|x| x == "tmp"))
            .count()
    }

    #[test]
    fn write_atomic_creates_parent_dir_replaces_target_and_leaves_no_tmp() {
        let temp = TempDir::new("replace");
        let nested = temp.0.join("nested").join("attachments");
        let path = nested.join("notes.md");

        write_atomic(&path, b"first").unwrap();
        write_atomic(&path, b"second").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "second");
        assert_eq!(tmp_leftovers(&nested), 0);

        let no_ext = nested.join("README");
        write_atomic(&no_ext, b"plain").unwrap();
        assert_eq!(std::fs::read_to_string(&no_ext).unwrap(), "plain");
        assert_eq!(tmp_leftovers(&nested), 0);
    }

    #[test]
    fn concurrent_writes_keep_one_complete_payload_and_leave_no_tmp() {
        let temp = TempDir::new("concurrent");
        let path = Arc::new(temp.0.join("prefs.json"));
        let thread_count = 4;
        let barrier = Arc::new(Barrier::new(thread_count));
        let payloads: Vec<Vec<u8>> = (0..thread_count)
            .map(|i| vec![b'a' + u8::try_from(i).unwrap(); 8192])
            .collect();

        let handles: Vec<_> = payloads
            .iter()
            .cloned()
            .map(|payload| {
                let path = Arc::clone(&path);
                let barrier = Arc::clone(&barrier);
                std::thread::spawn(move || {
                    barrier.wait();
                    write_atomic(&path, &payload).unwrap();
                })
            })
            .collect();

        for handle in handles {
            handle.join().unwrap();
        }

        let final_bytes = std::fs::read(path.as_ref()).unwrap();
        assert!(payloads.contains(&final_bytes));
        assert_eq!(tmp_leftovers(&temp.0), 0);
    }
}
