//! Double-tap Shift, detected with a listen-only CoreGraphics event tap.
//!
//! The global-shortcut plugin cannot express this: a bare modifier is not an
//! accelerator. So we watch `flagsChanged` directly and time the presses.

use core_foundation::base::TCFType;
use core_foundation::mach_port::CFMachPortRef;
use core_foundation::runloop::{kCFRunLoopCommonModes, CFRunLoop};
use core_graphics::event::{
    CGEventFlags, CGEventTap, CGEventTapLocation, CGEventTapOptions, CGEventTapPlacement,
    CGEventType, CallbackResult, EventField,
};
use std::cell::Cell;
use std::sync::mpsc::Sender;
use std::sync::Mutex;
use std::time::{Duration, Instant};

extern "C" {
    fn CGEventTapEnable(tap: CFMachPortRef, enable: bool);
}

// Watching the keyboard is gated on Input Monitoring, which is a different
// TCC service from Accessibility. AXIsProcessTrusted says nothing about it,
// and a tap created without it is handed back looking healthy but never
// receives an event.
#[link(name = "IOKit", kind = "framework")]
extern "C" {
    fn IOHIDCheckAccess(request: u32) -> u32;
    fn IOHIDRequestAccess(request: u32) -> bool;
}

const LISTEN_EVENT: u32 = 1;
const ACCESS_GRANTED: u32 = 0;

pub fn input_monitoring_granted() -> bool {
    unsafe { IOHIDCheckAccess(LISTEN_EVENT) == ACCESS_GRANTED }
}

/// Shows the system prompt the first time. Later calls just report status.
pub fn request_input_monitoring() -> bool {
    unsafe { IOHIDRequestAccess(LISTEN_EVENT) }
}

thread_local! {
    static TAP_PORT: Cell<CFMachPortRef> = const { Cell::new(std::ptr::null_mut()) };
}

const KEYCODE_LEFT_SHIFT: i64 = 56;
const KEYCODE_RIGHT_SHIFT: i64 = 60;

// The device-dependent half of CGEventFlags tells the two Shift keys apart.
// Reading the generic shift bit instead would misread "release left while
// right is held" as a fresh press.
const MASK_LEFT_SHIFT: u64 = 0x0000_0002;
const MASK_RIGHT_SHIFT: u64 = 0x0000_0004;

const OTHER_MODIFIERS: u64 = CGEventFlags::CGEventFlagCommand.bits()
    | CGEventFlags::CGEventFlagControl.bits()
    | CGEventFlags::CGEventFlagAlternate.bits();

const DOUBLE_TAP_WINDOW: Duration = Duration::from_millis(400);

#[derive(Default)]
struct Detector {
    last_key: Option<i64>,
    last_at: Option<Instant>,
}

impl Detector {
    fn reset(&mut self) {
        self.last_key = None;
        self.last_at = None;
    }

    /// True when this press completed a double-tap of the same Shift key.
    /// Which key it was does not matter, but they are told apart so that
    /// left-then-right is not mistaken for a double tap.
    fn press(&mut self, keycode: i64, now: Instant) -> bool {
        let repeat = self.last_key == Some(keycode)
            && self
                .last_at
                .is_some_and(|t| now.duration_since(t) < DOUBLE_TAP_WINDOW);

        if repeat {
            self.reset();
            return true;
        }

        self.last_key = Some(keycode);
        self.last_at = Some(now);
        false
    }
}

/// Blocks forever. Run it on its own thread; it needs a CFRunLoop of its own.
pub fn listen(tx: Sender<()>) {
    let detector = Mutex::new(Detector::default());

    let tap = CGEventTap::new(
        CGEventTapLocation::HID,
        CGEventTapPlacement::HeadInsertEventTap,
        // Listen-only. A default tap can swallow events, and swallowing Shift
        // breaks every capital letter on the system.
        CGEventTapOptions::ListenOnly,
        // Only real event types belong here. The tap-disabled events arrive at
        // the callback regardless, and listing them overflows the mask the
        // crate builds with `1 << event_type`.
        vec![CGEventType::FlagsChanged, CGEventType::KeyDown],
        move |_proxy, etype, event| {
            match etype {
                CGEventType::TapDisabledByTimeout | CGEventType::TapDisabledByUserInput => {
                    let port = TAP_PORT.with(|p| p.get());
                    if !port.is_null() {
                        unsafe { CGEventTapEnable(port, true) };
                    }
                }
                CGEventType::KeyDown => {
                    // Shift, A, Shift is typing, not a gesture.
                    detector.lock().unwrap().reset();
                }
                CGEventType::FlagsChanged => {
                    let keycode = event.get_integer_value_field(EventField::KEYBOARD_EVENT_KEYCODE);
                    let bits = event.get_flags().bits();

                    let mask = match keycode {
                        KEYCODE_LEFT_SHIFT => MASK_LEFT_SHIFT,
                        KEYCODE_RIGHT_SHIFT => MASK_RIGHT_SHIFT,
                        _ => {
                            detector.lock().unwrap().reset();
                            return CallbackResult::Keep;
                        }
                    };

                    if bits & OTHER_MODIFIERS != 0 {
                        detector.lock().unwrap().reset();
                        return CallbackResult::Keep;
                    }

                    // Only the press edge counts; the release is the same event type.
                    if bits & mask != 0 && detector.lock().unwrap().press(keycode, Instant::now()) {
                        let _ = tx.send(());
                    }
                }
                _ => {}
            }
            CallbackResult::Keep
        },
    );

    let Ok(tap) = tap else {
        eprintln!("jogpad: could not install the event tap, retrying.");
        return;
    };

    TAP_PORT.with(|p| p.set(tap.mach_port().as_concrete_TypeRef()));

    let source = tap
        .mach_port()
        .create_runloop_source(0)
        .expect("runloop source");
    CFRunLoop::get_current().add_source(&source, unsafe { kCFRunLoopCommonModes });
    tap.enable();
    CFRunLoop::run_current();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn two_taps_of_the_same_key_within_window_fire_and_reset() {
        let base = Instant::now();
        let mut detector = Detector::default();
        assert!(!detector.press(KEYCODE_LEFT_SHIFT, base));
        assert!(detector.press(
            KEYCODE_LEFT_SHIFT,
            base + DOUBLE_TAP_WINDOW - Duration::from_millis(1),
        ));
        // State cleared, so an immediate third tap is a fresh first tap.
        assert!(!detector.press(KEYCODE_LEFT_SHIFT, base + DOUBLE_TAP_WINDOW));
    }

    #[test]
    fn tap_at_or_past_window_does_not_fire_and_starts_new_pair() {
        let base = Instant::now();
        let mut detector = Detector::default();
        assert!(!detector.press(KEYCODE_LEFT_SHIFT, base));
        // Exact boundary is excluded (< DOUBLE_TAP_WINDOW), and becomes the new anchor.
        let at_boundary = base + DOUBLE_TAP_WINDOW;
        assert!(!detector.press(KEYCODE_LEFT_SHIFT, at_boundary));
        assert!(detector.press(
            KEYCODE_LEFT_SHIFT,
            at_boundary + DOUBLE_TAP_WINDOW - Duration::from_millis(1),
        ));

        let later = base + Duration::from_secs(2);
        assert!(!detector.press(KEYCODE_RIGHT_SHIFT, later));
        assert!(!detector.press(
            KEYCODE_RIGHT_SHIFT,
            later + DOUBLE_TAP_WINDOW + Duration::from_millis(1),
        ));
    }

    #[test]
    fn left_then_right_is_not_a_double_tap() {
        let base = Instant::now();
        let mut detector = Detector::default();
        assert!(!detector.press(KEYCODE_LEFT_SHIFT, base));
        assert!(!detector.press(KEYCODE_RIGHT_SHIFT, base + Duration::from_millis(100)));
        assert!(detector.press(KEYCODE_RIGHT_SHIFT, base + Duration::from_millis(200)));
    }

    #[test]
    fn a_keystroke_between_taps_cancels() {
        let base = Instant::now();
        let mut detector = Detector::default();
        assert!(!detector.press(KEYCODE_LEFT_SHIFT, base));
        detector.reset();
        assert!(!detector.press(KEYCODE_LEFT_SHIFT, base + Duration::from_millis(100)));
    }
}
