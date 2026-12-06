//! Starting the helper programs Lantern runs in the background.

use std::ffi::OsStr;
use std::process::Command;

/// A `Command` for a helper that runs out of sight (a converter, a version
/// probe). On Windows a console program started from a windowed app opens a
/// console window of its own for as long as it runs; `CREATE_NO_WINDOW` keeps
/// it hidden. Elsewhere this is `Command::new`.
pub fn background_command(program: impl AsRef<OsStr>) -> Command {
    #[allow(unused_mut)]
    let mut command = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}
