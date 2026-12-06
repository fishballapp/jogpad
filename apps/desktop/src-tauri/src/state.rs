//! Window state and path mapping.
//!
//! Rust no longer holds any notes model or domain logic. It owns the panel's
//! size and zoom in `window.json` and serves `notes.md` and `prefs.json` as
//! plain text through `fs_read`/`fs_write`.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};

pub struct AppState {
    pub dir: PathBuf, // app data dir
    /// The panel's size, in logical pixels, and the zoom the webview is at.
    /// Kept by Rust because it writes them on every resize, and one file
    /// needs one writer. Lives in window.json.
    window: Mutex<WindowState>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct WindowState {
    pub width: f64,
    pub height: f64,
    pub zoom: f64,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl AppState {
    pub fn new(dir: PathBuf, window: WindowState) -> AppState {
        AppState {
            dir,
            window: Mutex::new(window),
        }
    }

    /// Maps "notes.md" and "prefs.json" (and "window.json" internally) under `dir`.
    /// Any other name is an error, returned as `String`.
    pub fn path(&self, name: &str) -> Result<PathBuf, String> {
        match name {
            "notes.md" | "prefs.json" | "window.json" => Ok(self.dir.join(name)),
            _ => Err(format!("Unknown file: {name}")),
        }
    }

    /// Maps an attachment ref, `attachments/<file>`, under `dir`. The file
    /// part is one plain name: no separators, no dots-only names, so a ref
    /// from the notes file can never reach outside the folder.
    pub fn attachment_path(&self, attachment_ref: &str) -> Result<PathBuf, String> {
        let file = attachment_ref
            .strip_prefix("attachments/")
            .filter(|f| !f.is_empty() && f.chars().all(|c| c.is_ascii_alphanumeric() || c == '.'))
            .filter(|f| f.chars().any(|c| c != '.'))
            .ok_or_else(|| format!("Not an attachment: {attachment_ref}"))?;
        Ok(self.dir.join("attachments").join(file))
    }

    pub fn window(&self) -> WindowState {
        lock(&self.window).clone()
    }

    pub fn update_size(&self, width: f64, height: f64) -> Result<(), String> {
        let (changed, window) = {
            let mut guard = lock(&self.window);
            if guard.width == width && guard.height == height {
                (false, guard.clone())
            } else {
                guard.width = width;
                guard.height = height;
                (true, guard.clone())
            }
        };
        // Quitting does not flush anything, so a resize with no following
        // edit would otherwise be forgotten.
        if changed {
            self.write_window(&window)?;
        }
        Ok(())
    }

    pub fn set_zoom(&self, zoom: f64) -> Result<(f64, f64, f64, f64), String> {
        let (ratio, width, height, actual_zoom, window) = {
            let mut guard = lock(&self.window);
            let ratio = zoom / guard.zoom;
            guard.zoom = zoom;
            guard.width *= ratio;
            guard.height *= ratio;
            (ratio, guard.width, guard.height, guard.zoom, guard.clone())
        };
        self.write_window(&window)?;
        Ok((ratio, width, height, actual_zoom))
    }

    fn write_window(&self, window: &WindowState) -> Result<(), String> {
        let path = self.path("window.json")?;
        let json = serde_json::to_string_pretty(window).map_err(|e| e.to_string())?;
        crate::store::write_atomic(&path, json.as_bytes()).map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            static COUNTER: AtomicU64 = AtomicU64::new(0);
            let dir = std::env::temp_dir().join(format!(
                "jogpad-state-{label}-{}-{}",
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

    #[test]
    fn path_only_allows_whitelisted_files() {
        let dir = PathBuf::from("/tmp");
        let state = AppState::new(
            dir.clone(),
            WindowState {
                width: 380.0,
                height: 720.0,
                zoom: 1.0,
            },
        );
        assert_eq!(state.path("notes.md"), Ok(dir.join("notes.md")));
        assert_eq!(state.path("prefs.json"), Ok(dir.join("prefs.json")));
        assert_eq!(state.path("window.json"), Ok(dir.join("window.json")));
        assert_eq!(
            state.path("secret.txt"),
            Err("Unknown file: secret.txt".into())
        );
        assert_eq!(
            state.path("../notes.md"),
            Err("Unknown file: ../notes.md".into())
        );
    }

    #[test]
    fn attachment_refs_stay_inside_the_folder() {
        let dir = PathBuf::from("/tmp");
        let state = AppState::new(
            dir.clone(),
            WindowState {
                width: 380.0,
                height: 720.0,
                zoom: 1.0,
            },
        );
        assert_eq!(
            state.attachment_path("attachments/abc123.png"),
            Ok(dir.join("attachments").join("abc123.png"))
        );
        for rejected in [
            "attachments/../notes.md",
            "attachments/a/b.png",
            "attachments/a\\b.png",
            "attachments/.",
            "attachments/..",
            "attachments/...",
            "attachments/",
            "attachments/my file.png",
            "attachments/a\0b.png",
            "notes.md",
        ] {
            assert_eq!(
                state.attachment_path(rejected),
                Err(format!("Not an attachment: {rejected}")),
                "expected rejection for {rejected:?}"
            );
        }
    }

    #[test]
    fn update_size_skips_write_when_unchanged_and_persists_changes() {
        let temp = TempDir::new("resize");
        let state = AppState::new(
            temp.0.clone(),
            WindowState {
                width: 380.0,
                height: 720.0,
                zoom: 1.0,
            },
        );
        let window_file = temp.0.join("window.json");

        state.update_size(380.0, 720.0).unwrap();
        assert!(!window_file.exists());

        state.update_size(450.0, 810.0).unwrap();
        let saved: WindowState =
            serde_json::from_str(&std::fs::read_to_string(&window_file).unwrap()).unwrap();
        assert!((saved.width - 450.0).abs() < f64::EPSILON);
        assert!((saved.height - 810.0).abs() < f64::EPSILON);
        assert!((saved.zoom - 1.0).abs() < f64::EPSILON);
    }

    #[test]
    fn set_zoom_scales_dimensions_proportionally_and_persists() {
        let temp = TempDir::new("zoom");
        let state = AppState::new(
            temp.0.clone(),
            WindowState {
                width: 400.0,
                height: 600.0,
                zoom: 1.0,
            },
        );

        let (ratio, width, height, actual_zoom) = state.set_zoom(1.5).unwrap();
        assert!((ratio - 1.5).abs() < 1e-12);
        assert!((width - 600.0).abs() < 1e-12);
        assert!((height - 900.0).abs() < 1e-12);
        assert!((actual_zoom - 1.5).abs() < 1e-12);

        // A second zoom scales from the current dimensions and zoom, not a fixed base.
        let (ratio2, width2, height2, actual_zoom2) = state.set_zoom(0.75).unwrap();
        assert!((ratio2 - 0.5).abs() < 1e-12);
        assert!((width2 - 300.0).abs() < 1e-12);
        assert!((height2 - 450.0).abs() < 1e-12);
        assert!((actual_zoom2 - 0.75).abs() < 1e-12);

        let saved: WindowState =
            serde_json::from_str(&std::fs::read_to_string(temp.0.join("window.json")).unwrap())
                .unwrap();
        assert!((saved.width - 300.0).abs() < 1e-12);
        assert!((saved.height - 450.0).abs() < 1e-12);
        assert!((saved.zoom - 0.75).abs() < 1e-12);
    }
}
