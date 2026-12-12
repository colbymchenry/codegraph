//! Test support: proving a walk linear by timing it against itself in parts.
//!
//! A test that proves a walk linear times one run on an input of size `n`
//! against `PARTS` runs on the same shape of input at size `n / PARTS`,
//! back to back in one span. A linear walk takes about as long for the two;
//! a quadratic one takes up to `PARTS` times as long for the whole. Both
//! spans are about as long and do the same kind of work, so a busy machine
//! slows them alike. An earlier form held the walk to a multiple of other
//! code (a parse, a comment of spaces), which a busy machine did not slow
//! alike: a comment of 160,000 line terminators has 160,000 line starts and
//! one of spaces has one, and beside the other tests the first took twice
//! its quiet CPU time while the second took the same.
//!
//! The measurement
//!
//! - runs alone among the timing tests (`TIMING`, below),
//! - times the whole and the parts in turn, round after round, and takes the
//!   best of each,
//! - is made up to `ATTEMPTS` times, passing on the first attempt that meets
//!   the bound, and fails with every attempt's numbers.
//!
//! What it proves is growth, not speed: a walk that became ten times slower
//! and stayed linear would pass.

use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

/// Held for the whole of every timing measurement. `cargo test` runs the
/// crate's tests on every core at once, and two timing tests measured at the
/// same moment would each slow the other's whole or parts, whichever it
/// happened to be timing. The other tests still run beside a measurement:
/// the rounds and attempts are for them.
static TIMING: Mutex<()> = Mutex::new(());

/// How many parts the input is cut into.
pub(crate) const PARTS: usize = 16;
/// The whole may take this many times what its parts take.
const BOUND: u32 = 3;
/// And this much more, for the timer.
const SLACK: Duration = Duration::from_millis(2);
/// Rounds of an attempt: each times the whole once, then the parts.
const ROUNDS: usize = 3;
/// Attempts before the test fails.
const ATTEMPTS: usize = 3;
/// A round whose whole took longer than this and more than twice the bound
/// ends its attempt: a walk that is really quadratic takes seconds a run,
/// and the rounds left could not bring it under.
const HOPELESS_AFTER: Duration = Duration::from_millis(250);

/// The best times of one attempt: of one run on the whole input, and of
/// `PARTS` runs on a part back to back.
#[derive(Debug, Clone, Copy)]
struct Best {
    whole: Duration,
    parts: Duration,
}

impl Best {
    fn meets(&self) -> bool {
        self.whole <= self.parts * BOUND + SLACK
    }
}

/// The time of `runs` calls of `f` on `input`, back to back. What a call
/// returns is dropped inside the span.
fn time<I, T>(runs: usize, input: &I, f: &mut impl FnMut(&I) -> T) -> Duration {
    let t0 = Instant::now();
    for _ in 0..runs {
        drop(std::hint::black_box(f(input)));
    }
    t0.elapsed()
}

/// One attempt: the best of `ROUNDS` rounds, each one run on `whole` then
/// `parts` runs on `part`.
fn attempt<I, T>(whole: &I, part: &I, parts: usize, run: &mut impl FnMut(&I) -> T) -> Best {
    let mut best = Best { whole: Duration::MAX, parts: Duration::MAX };
    for _ in 0..ROUNDS {
        let t = time(1, whole, run);
        best.whole = best.whole.min(t);
        best.parts = best.parts.min(time(parts, part, run));
        if t > HOPELESS_AFTER && t > best.parts * (2 * BOUND) {
            break;
        }
    }
    best
}

/// Asserts that `run` grows linearly with its input: one run on
/// `make(n)` takes at most `BOUND` times (plus `SLACK`) what `PARTS` runs on
/// `make(n / PARTS)` take back to back, each the best of `ROUNDS` rounds
/// made in turn, on at least one of `ATTEMPTS` attempts. Both inputs are made
/// once, outside the timed spans, and the part is run once untimed first (a
/// grammar or regex set up on first use). The panic message names `what` and
/// lists every attempt's times. An assertion inside `run` fails the test as
/// usual; where `run` can end two ways (a walk that defers), the caller
/// checks that the whole and the part end the same way.
///
/// ```ignore
/// crate::timing::assert_linear("comment run", 20_000, |n| text(n), |s| extract(s));
/// ```
#[track_caller]
pub(crate) fn assert_linear<I, T>(what: &str, n: usize, make: impl Fn(usize) -> I, mut run: impl FnMut(&I) -> T) {
    let (whole, part) = (make(n), make(n / PARTS));
    let _alone = TIMING.lock().unwrap_or_else(PoisonError::into_inner);
    time(1, &part, &mut run);
    let mut attempts = Vec::with_capacity(ATTEMPTS);
    for _ in 0..ATTEMPTS {
        let best = attempt(&whole, &part, PARTS, &mut run);
        attempts.push(best);
        if best.meets() {
            return;
        }
    }
    panic!(
        "{what}: the whole over {BOUND} times its {PARTS} parts plus {SLACK:?} on all {ATTEMPTS} \
         attempts (best of up to {ROUNDS} rounds each): {attempts:?}"
    );
}
