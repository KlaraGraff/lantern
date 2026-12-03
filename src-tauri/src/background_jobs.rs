//! One queue for the heavy per-book work that runs behind the reader.
//!
//! A batch import used to start a local index build and a difficulty count for
//! every book at once: fifty books were a hundred threads taking turns on the
//! one write connection and the four read connections, and on the CPU the
//! reader needs to paint. Here at most [`max_running`] jobs run at a time and
//! the rest wait as plain data — a queued job holds no thread and no database
//! connection.
//!
//! Two tiers. [`Priority::Waiting`] is work someone is looking at right now
//! (the chat or X-ray found the index missing; the reader pressed "recompute");
//! it runs before anything [`Priority::Batch`] queued, so the book the reader is
//! waiting on never sits behind the rest of an import.
//!
//! A job is known by its [`JobKind`] and book. The same pair already waiting in
//! the queue is not added twice; a `Waiting` request for a pair that is queued
//! as `Batch` moves it to the waiting tier. A pair that is already *running*
//! does get a new entry: the running job may have read the book before the
//! change that triggered the new request.
//!
//! Exit leaves nothing half-done in the database: queued jobs just vanish with
//! the process. Callers that mark a book before queueing it (difficulty's
//! `'running'` row) re-queue those books on the next launch.
use std::collections::VecDeque;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Arc, Condvar, Mutex};

/// Jobs that run at the same time on a machine with `cores` cores: two cores
/// stay for the reader (its page and the main thread), and never more than
/// one fewer than the read connections — a job holds at most one read
/// connection at a time, so a foreground read always finds one free. At
/// least two, so one book moves while another waits on the write lock.
/// 4 cores → 2, 5 or more → 3.
pub fn limit_for_cores(cores: usize) -> usize {
    (crate::db::READ_POOL_SIZE - 1).min(cores.saturating_sub(2).max(2))
}

/// `limit_for_cores` for this machine.
pub fn max_running() -> usize {
    let cores = std::thread::available_parallelism().map_or(4, std::num::NonZeroUsize::get);
    limit_for_cores(cores)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum JobKind {
    /// Local grounding index (`ai::grounding::index::ensure_index`).
    Index,
    /// The reader's "rebuild this book's index" (`force_reindex`). Its own
    /// kind: it must not fold into a queued `Index`, which keeps an index
    /// that is current, and its caller waits for its result.
    ForcedIndex,
    /// Book difficulty and word counts (`commands::book_difficulty`).
    Difficulty,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Priority {
    /// Someone is waiting on this book now.
    Waiting,
    /// Follow-up work of an import or a preparation; nobody is looking yet.
    Batch,
}

/// What `submit` did with a request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Submitted {
    Queued,
    /// The same kind and book was already queued; the new work was dropped.
    AlreadyQueued,
    /// It was queued as `Batch` and now waits in the `Waiting` tier.
    Promoted,
}

type Work = Box<dyn FnOnce() + Send + 'static>;

struct Job {
    kind: JobKind,
    book_id: String,
    work: Work,
}

impl Job {
    fn is(&self, kind: JobKind, book_id: &str) -> bool {
        self.kind == kind && self.book_id == book_id
    }
}

struct State {
    waiting: VecDeque<Job>,
    batch: VecDeque<Job>,
    running: usize,
    max_running: usize,
}

struct Inner {
    state: Mutex<State>,
    /// Signalled whenever a worker finishes with an empty queue.
    idle: Condvar,
}

/// Cheap to clone; every clone is the same queue. The app keeps one in managed
/// state (`lib.rs`).
#[derive(Clone)]
pub struct BackgroundJobs {
    inner: Arc<Inner>,
}

thread_local! {
    static ON_WORKER: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// True on a thread that is running a queued job. Lets measurements tell the
/// queue's own database use apart from the reader's.
pub fn on_worker_thread() -> bool {
    ON_WORKER.with(|flag| flag.get())
}

impl Default for BackgroundJobs {
    fn default() -> Self {
        Self::new(max_running())
    }
}

impl BackgroundJobs {
    pub fn new(max_running: usize) -> Self {
        assert!(max_running > 0, "a queue that runs nothing never drains");
        Self {
            inner: Arc::new(Inner {
                state: Mutex::new(State {
                    waiting: VecDeque::new(),
                    batch: VecDeque::new(),
                    running: 0,
                    max_running,
                }),
                idle: Condvar::new(),
            }),
        }
    }

    /// Queue `work` for `book_id`, or fold it into the same job already queued.
    pub fn submit(
        &self,
        kind: JobKind,
        book_id: &str,
        priority: Priority,
        work: impl FnOnce() + Send + 'static,
    ) -> Submitted {
        let mut state = self.lock();
        let outcome = if state.waiting.iter().any(|job| job.is(kind, book_id)) {
            Submitted::AlreadyQueued
        } else if let Some(at) = state.batch.iter().position(|job| job.is(kind, book_id)) {
            if priority == Priority::Waiting {
                let job = state.batch.remove(at).expect("position is in range");
                state.waiting.push_back(job);
                Submitted::Promoted
            } else {
                Submitted::AlreadyQueued
            }
        } else {
            let job = Job {
                kind,
                book_id: book_id.to_string(),
                work: Box::new(work),
            };
            match priority {
                Priority::Waiting => state.waiting.push_back(job),
                Priority::Batch => state.batch.push_back(job),
            }
            Submitted::Queued
        };
        if outcome != Submitted::AlreadyQueued && state.running < state.max_running {
            state.running += 1;
            drop(state);
            self.start_worker();
        }
        outcome
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        // A job's panic is caught outside the lock, so poisoning would mean a
        // bug in this module; the queue's data is still consistent then.
        self.inner
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn start_worker(&self) {
        let queue = self.clone();
        let spawned = std::thread::Builder::new()
            .name("lantern-background-job".into())
            .spawn(move || queue.work_until_empty());
        if let Err(error) = spawned {
            log::error!("background jobs: could not start a worker: {error}");
            let mut state = self.lock();
            state.running -= 1;
            if state.running == 0 {
                self.inner.idle.notify_all();
            }
        }
    }

    fn work_until_empty(&self) {
        ON_WORKER.with(|flag| flag.set(true));
        loop {
            let job = {
                let mut state = self.lock();
                match state
                    .waiting
                    .pop_front()
                    .or_else(|| state.batch.pop_front())
                {
                    Some(job) => job,
                    None => {
                        state.running -= 1;
                        self.inner.idle.notify_all();
                        return;
                    }
                }
            };
            let Job {
                kind,
                book_id,
                work,
            } = job;
            if catch_unwind(AssertUnwindSafe(work)).is_err() {
                log::error!("background jobs: {kind:?} for {book_id} panicked");
            }
        }
    }

    /// Jobs waiting to start, both tiers.
    #[cfg(test)]
    pub fn queued(&self) -> usize {
        let state = self.lock();
        state.waiting.len() + state.batch.len()
    }

    /// Block until nothing is queued and nothing runs. Tests and probes only.
    #[cfg(test)]
    pub fn wait_idle(&self) {
        let mut state = self.lock();
        while state.running > 0 || !state.waiting.is_empty() || !state.batch.is_empty() {
            state = self
                .inner
                .idle
                .wait(state)
                .unwrap_or_else(std::sync::PoisonError::into_inner);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::mpsc;
    use std::time::Duration;

    /// A gate the test opens by hand, so jobs stay "running" as long as needed.
    fn gate() -> (Arc<(Mutex<bool>, Condvar)>, impl Fn() + Clone) {
        let gate = Arc::new((Mutex::new(false), Condvar::new()));
        let opener = {
            let gate = Arc::clone(&gate);
            move || {
                *gate.0.lock().unwrap() = true;
                gate.1.notify_all();
            }
        };
        (gate, opener)
    }

    fn wait_gate(gate: &(Mutex<bool>, Condvar)) {
        let mut open = gate.0.lock().unwrap();
        while !*open {
            open = gate.1.wait(open).unwrap();
        }
    }

    #[test]
    fn the_limit_follows_the_cores_and_leaves_a_read_connection_free() {
        for (cores, limit) in [(1, 2), (2, 2), (4, 2), (5, 3), (6, 3), (18, 3)] {
            assert_eq!(limit_for_cores(cores), limit, "{cores} cores");
            assert!(limit_for_cores(cores) < crate::db::READ_POOL_SIZE);
        }
        assert!(max_running() < crate::db::READ_POOL_SIZE);
    }

    #[test]
    fn fifty_books_never_run_more_than_two_at_once() {
        let jobs = BackgroundJobs::new(2);
        let now = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let done = Arc::new(AtomicUsize::new(0));
        let threads = Arc::new(Mutex::new(std::collections::HashSet::new()));
        for book in 0..50 {
            for kind in [JobKind::Index, JobKind::Difficulty] {
                let (now, peak, done, threads) = (
                    Arc::clone(&now),
                    Arc::clone(&peak),
                    Arc::clone(&done),
                    Arc::clone(&threads),
                );
                jobs.submit(kind, &format!("book-{book}"), Priority::Batch, move || {
                    let running = now.fetch_add(1, Ordering::SeqCst) + 1;
                    peak.fetch_max(running, Ordering::SeqCst);
                    threads.lock().unwrap().insert(std::thread::current().id());
                    std::thread::sleep(Duration::from_micros(300));
                    now.fetch_sub(1, Ordering::SeqCst);
                    done.fetch_add(1, Ordering::SeqCst);
                });
            }
        }
        jobs.wait_idle();
        assert_eq!(done.load(Ordering::SeqCst), 100);
        assert!(
            peak.load(Ordering::SeqCst) <= 2,
            "peak {}",
            peak.load(Ordering::SeqCst)
        );
        assert_eq!(
            peak.load(Ordering::SeqCst),
            2,
            "two should run side by side"
        );
        // Queued jobs hold no thread: one hundred jobs ran on two workers.
        assert!(threads.lock().unwrap().len() <= 2);
    }

    #[test]
    fn a_waiting_request_starts_next_ahead_of_the_batch() {
        let jobs = BackgroundJobs::new(2);
        let (first_gate, open_first) = gate();
        let (second_gate, open_second) = gate();
        let (order_tx, order_rx) = mpsc::channel::<String>();
        // Two batch jobs occupy both workers, each until its own gate opens …
        let (started_tx, started_rx) = mpsc::channel::<()>();
        for (book, gate) in [(0, first_gate), (1, second_gate)] {
            let started = started_tx.clone();
            jobs.submit(
                JobKind::Index,
                &format!("busy-{book}"),
                Priority::Batch,
                move || {
                    started.send(()).unwrap();
                    wait_gate(&gate);
                },
            );
        }
        started_rx.recv().unwrap();
        started_rx.recv().unwrap();
        // … while 48 more wait behind them.
        for book in 0..48 {
            let tx = order_tx.clone();
            jobs.submit(
                JobKind::Index,
                &format!("batch-{book}"),
                Priority::Batch,
                move || {
                    tx.send(format!("batch-{book}")).unwrap();
                },
            );
        }
        assert_eq!(jobs.queued(), 48);
        let tx = order_tx.clone();
        let outcome = jobs.submit(JobKind::Index, "reader", Priority::Waiting, move || {
            tx.send("reader".into()).unwrap();
        });
        assert_eq!(outcome, Submitted::Queued);
        // One worker frees up: the next job it takes is the reader's.
        open_first();
        assert_eq!(order_rx.recv().unwrap(), "reader");
        open_second();
        jobs.wait_idle();
        drop(order_tx);
        assert_eq!(order_rx.iter().count(), 48);
    }

    #[test]
    fn a_waiting_request_for_a_queued_batch_book_moves_it_forward() {
        let jobs = BackgroundJobs::new(1);
        let (gate, open) = gate();
        let (order_tx, order_rx) = mpsc::channel::<String>();
        let (started_tx, started_rx) = mpsc::channel::<()>();
        {
            let gate = Arc::clone(&gate);
            jobs.submit(JobKind::Index, "busy", Priority::Batch, move || {
                started_tx.send(()).unwrap();
                wait_gate(&gate);
            });
        }
        started_rx.recv().unwrap();
        for book in 0..48 {
            let tx = order_tx.clone();
            jobs.submit(
                JobKind::Index,
                &format!("book-{book}"),
                Priority::Batch,
                move || {
                    tx.send(format!("book-{book}")).unwrap();
                },
            );
        }
        let outcome = jobs.submit(JobKind::Index, "book-47", Priority::Waiting, || {
            panic!("the queued job runs, not this copy")
        });
        assert_eq!(outcome, Submitted::Promoted);
        assert_eq!(jobs.queued(), 48, "promoted, not added");
        open();
        jobs.wait_idle();
        drop(order_tx);
        let order: Vec<String> = order_rx.iter().collect();
        assert_eq!(order.first().map(String::as_str), Some("book-47"));
        assert_eq!(order.len(), 48);
    }

    #[test]
    fn the_same_book_queued_twice_runs_once() {
        let jobs = BackgroundJobs::new(1);
        let (gate, open) = gate();
        let runs = Arc::new(AtomicUsize::new(0));
        let (started_tx, started_rx) = mpsc::channel::<()>();
        {
            let gate = Arc::clone(&gate);
            jobs.submit(JobKind::Difficulty, "busy", Priority::Batch, move || {
                started_tx.send(()).unwrap();
                wait_gate(&gate);
            });
        }
        // The only worker is taken, so everything below stays queued.
        started_rx.recv().unwrap();
        let outcomes: Vec<Submitted> = [
            Priority::Batch,
            Priority::Batch,
            Priority::Waiting,
            Priority::Waiting,
            Priority::Batch,
        ]
        .into_iter()
        .map(|priority| {
            let runs = Arc::clone(&runs);
            jobs.submit(JobKind::Difficulty, "book", priority, move || {
                runs.fetch_add(1, Ordering::SeqCst);
            })
        })
        .collect();
        assert_eq!(
            outcomes,
            [
                Submitted::Queued,
                Submitted::AlreadyQueued,
                Submitted::Promoted,
                Submitted::AlreadyQueued,
                Submitted::AlreadyQueued
            ]
        );
        // A different kind for the same book is its own job.
        let other = Arc::clone(&runs);
        assert_eq!(
            jobs.submit(JobKind::Index, "book", Priority::Batch, move || {
                other.fetch_add(100, Ordering::SeqCst);
            }),
            Submitted::Queued
        );
        open();
        jobs.wait_idle();
        assert_eq!(runs.load(Ordering::SeqCst), 101);
    }

    #[test]
    fn a_book_already_running_can_be_queued_again() {
        let jobs = BackgroundJobs::new(1);
        let (gate, open) = gate();
        let runs = Arc::new(AtomicUsize::new(0));
        let (started_tx, started_rx) = mpsc::channel::<()>();
        {
            let gate = Arc::clone(&gate);
            let runs = Arc::clone(&runs);
            jobs.submit(JobKind::Index, "book", Priority::Batch, move || {
                started_tx.send(()).unwrap();
                wait_gate(&gate);
                runs.fetch_add(1, Ordering::SeqCst);
            });
        }
        started_rx.recv().unwrap();
        let again = Arc::clone(&runs);
        assert_eq!(
            jobs.submit(JobKind::Index, "book", Priority::Batch, move || {
                again.fetch_add(1, Ordering::SeqCst);
            }),
            Submitted::Queued
        );
        open();
        jobs.wait_idle();
        assert_eq!(runs.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn a_panicking_job_does_not_stall_the_queue() {
        let jobs = BackgroundJobs::new(1);
        let runs = Arc::new(AtomicUsize::new(0));
        jobs.submit(JobKind::Index, "bad", Priority::Batch, || panic!("boom"));
        let after = Arc::clone(&runs);
        jobs.submit(JobKind::Index, "good", Priority::Batch, move || {
            after.fetch_add(1, Ordering::SeqCst);
        });
        jobs.wait_idle();
        assert_eq!(runs.load(Ordering::SeqCst), 1);
        // And the queue still starts workers afterwards.
        let later = Arc::clone(&runs);
        jobs.submit(JobKind::Index, "later", Priority::Batch, move || {
            later.fetch_add(1, Ordering::SeqCst);
        });
        jobs.wait_idle();
        assert_eq!(runs.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn jobs_know_they_run_on_a_worker() {
        assert!(!on_worker_thread());
        let jobs = BackgroundJobs::new(1);
        let seen = Arc::new(AtomicUsize::new(0));
        let flag = Arc::clone(&seen);
        jobs.submit(JobKind::Index, "book", Priority::Batch, move || {
            if on_worker_thread() {
                flag.store(1, Ordering::SeqCst);
            }
        });
        jobs.wait_idle();
        assert_eq!(seen.load(Ordering::SeqCst), 1);
    }
}
