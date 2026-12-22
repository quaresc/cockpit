//! Process, executable and filesystem operations for the host platform.

use std::fs::OpenOptions;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Command;

#[cfg(unix)]
use std::os::unix::{
    fs::{OpenOptionsExt, PermissionsExt},
    process::CommandExt,
};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
use windows_sys::Win32::{
    Foundation::{CloseHandle, HANDLE, WAIT_TIMEOUT},
    System::JobObjects::{AssignProcessToJobObject, CreateJobObjectW, TerminateJobObject},
    System::Threading::*,
};

pub fn alive(pid: u64) -> bool {
    #[cfg(unix)]
    {
        pid > 0 && unsafe { libc::kill(pid as i32, 0) } == 0
    }
    #[cfg(windows)]
    {
        let Some(pid) = u32::try_from(pid).ok().filter(|pid| *pid > 0) else { return false };
        // SAFETY: the handle is checked, queried into a live local, and closed once.
        unsafe {
            let handle = OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return false;
            }
            // The exit code 259 is also STILL_ACTIVE, so only the wait tells an exited process from a running one.
            let active = WaitForSingleObject(handle, 0) == WAIT_TIMEOUT;
            CloseHandle(handle);
            active
        }
    }
}

/// When a process started, in FILETIME ticks: with its pid it names one process for good, since a pid is reused.
#[cfg(windows)]
pub fn started(pid: u64) -> Option<u64> {
    use windows_sys::Win32::Foundation::FILETIME;
    let pid = u32::try_from(pid).ok().filter(|pid| *pid > 0)?;
    // SAFETY: the handle is checked, the times are live locals, and the handle is closed once.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let (mut created, mut exited, mut kernel, mut user): (FILETIME, FILETIME, FILETIME, FILETIME) = std::mem::zeroed();
        let ok = GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) != 0;
        CloseHandle(handle);
        ok.then(|| (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime))
    }
}

/// When a process started; always `None` on Unix, where a run is found by its process group.
#[cfg(unix)]
pub fn started(_pid: u64) -> Option<u64> {
    None
}

/// Whether the process that started at `created` still runs. On Windows a pid that now belongs to another process, or a
/// record with no start time, is not alive; on Unix the start time is not kept and the pid decides.
pub fn alive_since(pid: u64, created: Option<u64>) -> bool {
    #[cfg(windows)]
    return created.is_some_and(|c| c > 0 && started(pid) == Some(c)) && alive(pid);
    #[cfg(unix)]
    {
        let _ = created;
        alive(pid)
    }
}

/// The executable file of a running process.
#[cfg(windows)]
pub fn image(pid: u64) -> Option<PathBuf> {
    let pid = u32::try_from(pid).ok().filter(|pid| *pid > 0)?;
    // SAFETY: the handle is checked, the buffer outlives the call and `len` is its capacity, and the handle is closed once.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len) != 0;
        CloseHandle(handle);
        ok.then(|| PathBuf::from(String::from_utf16_lossy(&buf[..len as usize])))
    }
}

pub fn terminate(pid: u64) {
    #[cfg(unix)]
    unsafe {
        libc::kill(pid as i32, libc::SIGTERM);
    }
    #[cfg(windows)]
    if pid > 0 {
        taskkill_tree(pid);
    }
}

/// Windowless processes have no graceful signal, so stopping one always kills its tree.
#[cfg(windows)]
fn taskkill_tree(pid: u64) {
    let _ = Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .status();
}

pub fn kill(pid: u64) {
    #[cfg(unix)]
    unsafe {
        libc::kill(pid as i32, libc::SIGKILL);
    }
    #[cfg(windows)]
    {
        let Some(pid) = u32::try_from(pid).ok().filter(|pid| *pid > 0) else { return };
        // SAFETY: only a successfully opened handle is terminated and closed.
        unsafe {
            let handle = OpenProcess(PROCESS_TERMINATE, 0, pid);
            if !handle.is_null() {
                TerminateProcess(handle, 1);
                CloseHandle(handle);
            }
        }
    }
}

pub fn signal_group(pid: u64, force: bool) {
    signal_group_since(pid, force, None);
}

/// Like `signal_group`, for a process a record names: on Windows, without a held job the tree is killed only when the pid
/// still belongs to the process that started at `created` (`Some(0)`: the record has no start time, so never).
/// Unix signals the run's own group, and `created` is unused.
pub fn signal_group_since(pid: u64, force: bool, created: Option<u64>) {
    if pid > 0 {
        #[cfg(unix)]
        {
            let _ = created;
            let sig = if force { libc::SIGKILL } else { libc::SIGTERM };
            // SAFETY: the group is the run's own, started with process_group(0).
            unsafe { libc::kill(-(pid as i32), sig) };
        }
        #[cfg(windows)]
        {
            let _ = force;
            let held = take_job(pid);
            if let Some(job) = held {
                // SAFETY: the job handle is ours, from `spawn_in_job`, and is closed once.
                unsafe {
                    TerminateJobObject(job as HANDLE, 1);
                    CloseHandle(job as HANDLE);
                }
            }
            if held.is_some() || created.is_none() || started(pid) == created {
                taskkill_tree(pid);
            }
        }
    }
}

/// Windows job handles of the processes `spawn_in_job` started, by pid.
#[cfg(windows)]
static JOBS: std::sync::Mutex<Vec<(u64, usize)>> = std::sync::Mutex::new(Vec::new());

#[cfg(windows)]
fn take_job(pid: u64) -> Option<usize> {
    let mut jobs = JOBS.lock().unwrap_or_else(|e| e.into_inner());
    jobs.iter().position(|(p, _)| *p == pid).map(|i| jobs.swap_remove(i).1)
}

/// Starts `cmd` in a job of its own, so `signal_group` ends everything it started. MSYS `sh` forks through intermediate
/// processes, which breaks the parent links `taskkill /T` follows. On Windows the child starts suspended and runs only once
/// it is in the job, so nothing it forks escapes; on Unix this is a plain `spawn`, the group does the work.
pub fn spawn_in_job(cmd: &mut Command) -> io::Result<std::process::Child> {
    #[cfg(unix)]
    {
        cmd.spawn()
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        let child = cmd.creation_flags(CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW | CREATE_SUSPENDED).spawn()?;
        let pid = child.id();
        // SAFETY: the job is checked and either kept in JOBS or closed here; the child handle is owned by `child`.
        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if !job.is_null() && AssignProcessToJobObject(job, child.as_raw_handle() as HANDLE) != 0 {
                JOBS.lock().unwrap_or_else(|e| e.into_inner()).push((u64::from(pid), job as usize));
            } else {
                eprintln!("cockpit: process {pid} runs outside a job: {}", io::Error::last_os_error());
                if !job.is_null() {
                    CloseHandle(job);
                }
            }
        }
        if let Err(e) = resume(pid) {
            let mut child = child;
            let _ = child.kill();
            release(u64::from(pid));
            return Err(e);
        }
        Ok(child)
    }
}

/// Resumes the threads of a process created suspended.
#[cfg(windows)]
fn resume(pid: u32) -> io::Result<()> {
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, TH32CS_SNAPTHREAD, THREADENTRY32, Thread32First, Thread32Next};
    // SAFETY: the snapshot and each thread handle are checked and closed once; the entry is a live local with its size set.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        let mut entry: THREADENTRY32 = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<THREADENTRY32>() as u32;
        let mut resumed = false;
        let mut more = Thread32First(snapshot, &mut entry) != 0;
        while more {
            if entry.th32OwnerProcessID == pid {
                let thread = OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID);
                if !thread.is_null() {
                    resumed |= ResumeThread(thread) != u32::MAX;
                    CloseHandle(thread);
                }
            }
            more = Thread32Next(snapshot, &mut entry) != 0;
        }
        CloseHandle(snapshot);
        if resumed { Ok(()) } else { Err(io::Error::other(format!("no thread of process {pid} could be resumed"))) }
    }
}

/// One row of the process table, as `ps -o pid=,ppid=,%cpu=,rss=` gives it.
#[cfg(windows)]
pub struct Process {
    pub pid: u32,
    pub ppid: u32,
    /// CPU time over the process's lifetime, in percent of one core (what ps's %cpu is on Linux).
    pub cpu: f64,
    pub rss_kb: u64,
    pub command_line: Option<String>,
    /// When it started, in FILETIME ticks; 0 when the system would not say.
    pub created: u64,
}

/// Zeroes the parent of every process whose parent is not provably older: Windows keeps a dead parent's pid, and reuses it.
#[cfg(windows)]
pub fn sever_stale_parents(rows: &mut [Process]) {
    let created: std::collections::HashMap<u32, u64> = rows.iter().map(|p| (p.pid, p.created)).collect();
    for row in rows {
        let parent = created.get(&row.ppid).copied().unwrap_or(0);
        if parent == 0 || row.created == 0 || parent >= row.created {
            row.ppid = 0;
        }
    }
}

/// Every process, with the CPU and memory of those this one may query; the others read 0.
#[cfg(windows)]
pub fn processes() -> Vec<Process> {
    use windows_sys::Win32::Foundation::{FILETIME, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS};
    use windows_sys::Win32::System::ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
    use windows_sys::Win32::System::SystemInformation::GetSystemTimeAsFileTime;
    let ticks = |t: FILETIME| (u64::from(t.dwHighDateTime) << 32) | u64::from(t.dwLowDateTime);
    let mut found = Vec::new();
    // SAFETY: the snapshot and each process handle are checked and closed once; every struct is a live local with its size set.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return found;
        }
        let mut now: FILETIME = std::mem::zeroed();
        GetSystemTimeAsFileTime(&mut now);
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut more = Process32FirstW(snapshot, &mut entry) != 0;
        while more {
            let mut process = Process { pid: entry.th32ProcessID, ppid: entry.th32ParentProcessID, cpu: 0.0, rss_kb: 0, command_line: None, created: 0 };
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, process.pid);
            if !handle.is_null() {
                process.command_line = command_line_handle(handle);
                let (mut created, mut exited, mut kernel, mut user): (FILETIME, FILETIME, FILETIME, FILETIME) = std::mem::zeroed();
                if GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) != 0 {
                    process.created = ticks(created);
                    let lived = ticks(now).saturating_sub(ticks(created));
                    if lived > 0 {
                        process.cpu = (ticks(kernel) + ticks(user)) as f64 / lived as f64 * 100.0;
                    }
                }
                let mut memory: PROCESS_MEMORY_COUNTERS = std::mem::zeroed();
                memory.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
                if K32GetProcessMemoryInfo(handle, &mut memory, memory.cb) != 0 {
                    process.rss_kb = memory.WorkingSetSize as u64 / 1024;
                }
                CloseHandle(handle);
            }
            found.push(process);
            more = Process32NextW(snapshot, &mut entry) != 0;
        }
        CloseHandle(snapshot);
    }
    found.retain(|p| p.command_line.is_some());
    found
}

/// Runs `handler` when the console is interrupted, broken, closed or the system shuts down; the handler ends the process.
#[cfg(windows)]
pub fn on_console_shutdown(handler: impl Fn() + Send + Sync + 'static) {
    use windows_sys::Win32::System::Console::{CTRL_BREAK_EVENT, CTRL_C_EVENT, CTRL_CLOSE_EVENT, CTRL_SHUTDOWN_EVENT, SetConsoleCtrlHandler};
    static HANDLER: std::sync::OnceLock<Box<dyn Fn() + Send + Sync>> = std::sync::OnceLock::new();
    extern "system" fn ctrl(event: u32) -> i32 {
        match (event, HANDLER.get()) {
            (CTRL_C_EVENT | CTRL_BREAK_EVENT | CTRL_CLOSE_EVENT | CTRL_SHUTDOWN_EVENT, Some(handler)) => {
                handler();
                1
            }
            _ => 0,
        }
    }
    if HANDLER.set(Box::new(handler)).is_ok() {
        // SAFETY: `ctrl` is a plain function that lives for the whole process.
        unsafe { SetConsoleCtrlHandler(Some(ctrl), 1) };
    }
}

/// Forgets the job of a process that ended; its leftovers are not killed.
pub fn release(pid: u64) {
    #[cfg(windows)]
    if let Some(job) = take_job(pid) {
        // SAFETY: the job handle is ours, from `spawn_in_job`, and is closed once.
        unsafe { CloseHandle(job as HANDLE) };
    }
    #[cfg(unix)]
    let _ = pid;
}

/// Adds `args` to `cmd`. On Windows each is quoted for the MSYS `sh`, which loses the quotes inside an argument that has no space.
/// Every argument given to a command that starts `shell()` goes through here.
pub fn args<I, S>(cmd: &mut Command, args: I) -> &mut Command
where
    I: IntoIterator<Item = S>,
    S: AsRef<std::ffi::OsStr>,
{
    #[cfg(unix)]
    {
        cmd.args(args)
    }
    #[cfg(windows)]
    {
        for arg in args {
            cmd.raw_arg(quote(&arg.as_ref().to_string_lossy()));
        }
        cmd
    }
}

/// Quotes one argument as the Windows command line rules ask: backslashes double only before a quote.
#[cfg(windows)]
fn quote(arg: &str) -> String {
    let mut out = String::from("\"");
    let mut slashes = 0;
    for c in arg.chars() {
        match c {
            '\\' => slashes += 1,
            '"' => {
                out.extend(std::iter::repeat_n('\\', slashes * 2 + 1));
                out.push('"');
                slashes = 0;
            }
            _ => {
                out.extend(std::iter::repeat_n('\\', slashes));
                out.push(c);
                slashes = 0;
            }
        }
    }
    out.extend(std::iter::repeat_n('\\', slashes * 2));
    out.push('"');
    out
}

/// One word for a PowerShell line, single-quoted: PowerShell reads the curly quotes as quotes too, so each is doubled as `'` is.
pub fn ps_quote(word: &str) -> String {
    let mut out = String::from("'");
    for c in word.chars() {
        out.push(c);
        if matches!(c, '\'' | '\u{2018}' | '\u{2019}' | '\u{201A}' | '\u{201B}') {
            out.push(c);
        }
    }
    out.push('\'');
    out
}

pub fn new_group(cmd: &mut Command) -> &mut Command {
    #[cfg(unix)]
    {
        cmd.process_group(0)
    }
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW)
    }
}

pub fn detach(cmd: &mut Command) -> &mut Command {
    #[cfg(unix)]
    {
        // SAFETY: setsid only detaches the child from the terminal, between fork and exec.
        unsafe {
            cmd.pre_exec(|| {
                libc::setsid();
                Ok(())
            });
        }
        cmd
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::{HANDLE_FLAG_INHERIT, SetHandleInformation};
        // Command duplicates configured stdio; the caller's original pipes must not keep its output open in the child.
        // Verified by `a_detached_spawn_leaves_later_children_their_parents_stdout`: clearing the flag does not stop later children
        // from inheriting this process's stdout, because `Stdio::inherit` and the default duplicate the handle as inheritable.
        for handle in [std::io::stdin().as_raw_handle(), std::io::stdout().as_raw_handle(), std::io::stderr().as_raw_handle()] {
            // SAFETY: these are this process's standard handles; clearing inheritance does not close them.
            unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0) };
        }
        // DETACHED_PROCESS would make Windows ignore CREATE_NO_WINDOW and give every console grandchild a visible window.
        cmd.creation_flags(CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW)
    }
}

/// Fills the bytes from the Windows system random source.
#[cfg(windows)]
pub fn random_bytes(bytes: &mut [u8]) -> std::io::Result<()> {
    use windows_sys::Win32::Security::Cryptography::{BCRYPT_USE_SYSTEM_PREFERRED_RNG, BCryptGenRandom};
    let len = u32::try_from(bytes.len()).map_err(std::io::Error::other)?;
    // SAFETY: bytes points to len writable bytes; the system provider needs no algorithm handle.
    let status = unsafe { BCryptGenRandom(std::ptr::null_mut(), bytes.as_mut_ptr(), len, BCRYPT_USE_SYSTEM_PREFERRED_RNG) };
    if status < 0 {
        return Err(std::io::Error::other(format!("BCryptGenRandom failed: {status:#x}")));
    }
    Ok(())
}

pub fn executable(path: &Path) -> bool {
    #[cfg(unix)]
    {
        std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    }
    #[cfg(windows)]
    {
        path.is_file()
            && path.extension().is_some_and(|ext| extensions().iter().any(|e| e.trim_start_matches('.').eq_ignore_ascii_case(&ext.to_string_lossy())))
    }
}

pub fn which(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    #[cfg(unix)]
    {
        std::env::split_paths(&path).map(|dir| dir.join(name)).find(|p| executable(p))
    }
    #[cfg(windows)]
    {
        std::env::split_paths(&path).find_map(|dir| {
            let bare = dir.join(name);
            if executable(&bare) {
                return Some(bare);
            }
            extensions().iter().map(|ext| dir.join(format!("{name}{ext}"))).find(|p| executable(p))
        })
    }
}

#[cfg(windows)]
fn extensions() -> Vec<String> {
    std::env::var("PATHEXT").unwrap_or_else(|_| ".exe;.cmd;.bat;.com".into()).split(';').filter(|s| !s.is_empty()).map(String::from).collect()
}

pub fn private_file(opts: &mut OpenOptions) -> &mut OpenOptions {
    #[cfg(unix)]
    {
        opts.mode(0o600)
    }
    #[cfg(windows)]
    {
        opts
    } // The profile directory's ACL protects private files.
}

pub fn set_mode(path: &Path, mode: u32) -> io::Result<()> {
    #[cfg(unix)]
    {
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
    }
    #[cfg(windows)]
    {
        let _ = (path, mode);
        Ok(())
    }
}

pub fn link_dir(target: &Path, link: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link)
    }
    #[cfg(windows)]
    {
        // mklink treats forward slashes in directory names as switches.
        let target: PathBuf = target.components().collect();
        let link: PathBuf = link.components().collect();
        let status = Command::new("cmd").args(["/c", "mklink", "/J"]).arg(link).arg(target).creation_flags(CREATE_NO_WINDOW).status()?;
        if status.success() { Ok(()) } else { Err(io::Error::other("directory junction failed")) }
    }
}

/// A command for `program` and its `args`. The program `sh` is the platform shell and gets its arguments through `args`.
pub fn command<I, S>(program: &str, args: I) -> Command
where
    I: IntoIterator<Item = S>,
    S: AsRef<std::ffi::OsStr>,
{
    if program != "sh" {
        let mut command = Command::new(program);
        command.args(args);
        return command;
    }
    let mut command = Command::new(shell());
    self::args(&mut command, args);
    command
}

/// The shell to run scripts with. On Windows it is the MSYS `sh`: pass its arguments through `args`, never `arg` or `args`.
pub fn shell() -> PathBuf {
    #[cfg(unix)]
    {
        "sh".into()
    }
    #[cfg(windows)]
    {
        if let Some(path) = std::env::var_os("COCKPIT_SH").filter(|p| !p.is_empty()) {
            return path.into();
        }
        if let Some(path) = std::env::var_os("PATH") {
            for dir in std::env::split_paths(&path) {
                if wsl_path(&dir) {
                    continue;
                }
                let shell = dir.join("sh.exe");
                if shell.is_file() {
                    return shell;
                }
            }
        }
        if let Some(root) = std::env::var_os("ProgramFiles") {
            for rel in ["Git/usr/bin/sh.exe", "Git/bin/sh.exe"] {
                let path = PathBuf::from(&root).join(rel);
                if path.is_file() {
                    return path;
                }
            }
        }
        "sh".into()
    }
}

#[cfg(windows)]
fn wsl_path(path: &Path) -> bool {
    let path = path.to_string_lossy().replace('/', "\\").to_ascii_lowercase();
    let system = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into()).replace('/', "\\").to_ascii_lowercase();
    path == system || path.starts_with(&format!("{}\\", system.trim_end_matches('\\'))) || path.split('\\').any(|part| part == "windowsapps")
}

pub fn exe_name(base: &str) -> String {
    #[cfg(unix)]
    {
        base.into()
    }
    #[cfg(windows)]
    {
        format!("{base}.exe")
    }
}

/// The console's echo of typed input, off while it lives; nothing changes when stdin is not a console.
#[cfg(windows)]
pub struct EchoOff(Option<(windows_sys::Win32::Foundation::HANDLE, u32)>);

#[cfg(windows)]
impl EchoOff {
    pub fn on_stdin() -> EchoOff {
        // SAFETY: the standard input handle is owned by the process and stays open.
        Self::on(unsafe { windows_sys::Win32::System::Console::GetStdHandle(windows_sys::Win32::System::Console::STD_INPUT_HANDLE) })
    }

    fn on(input: HANDLE) -> EchoOff {
        use windows_sys::Win32::System::Console::{ENABLE_ECHO_INPUT, GetConsoleMode, SetConsoleMode};
        let mut mode = 0;
        // SAFETY: `mode` is a live local; GetConsoleMode fails, and nothing is changed, for a handle that is not a console.
        unsafe {
            if input.is_null() || input == windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE || GetConsoleMode(input, &mut mode) == 0 {
                return EchoOff(None);
            }
            SetConsoleMode(input, mode & !ENABLE_ECHO_INPUT);
        }
        EchoOff(Some((input, mode)))
    }
}

#[cfg(windows)]
impl Drop for EchoOff {
    fn drop(&mut self) {
        if let Some((input, mode)) = self.0 {
            // SAFETY: puts back the mode GetConsoleMode read from the same handle.
            unsafe { windows_sys::Win32::System::Console::SetConsoleMode(input, mode) };
        }
    }
}

/// Waits for a child to exit while its process id remains held by the caller.
pub fn wait_exit(child: &std::process::Child) -> io::Result<()> {
    #[cfg(unix)]
    {
        loop {
            // SAFETY: waitid writes the supplied siginfo; WNOWAIT leaves the child for its owner to reap.
            let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
            let r = unsafe { libc::waitid(libc::P_PID, child.id() as libc::id_t, &mut info, libc::WEXITED | libc::WNOWAIT) };
            if r == 0 || io::Error::last_os_error().kind() != io::ErrorKind::Interrupted {
                break;
            }
        }
        Ok(())
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        // SAFETY: Child owns this process handle throughout the wait.
        if unsafe { WaitForSingleObject(child.as_raw_handle() as HANDLE, INFINITE) } == windows_sys::Win32::Foundation::WAIT_FAILED {
            Err(io::Error::last_os_error())
        } else {
            Ok(())
        }
    }
}

/// Makes a TCP close discard queued output and reset the peer.
#[cfg(windows)]
pub fn reset_tcp(stream: &std::net::TcpStream) {
    use std::os::windows::io::AsRawSocket;
    use windows_sys::Win32::Networking::WinSock::{LINGER, SO_LINGER, SOL_SOCKET, setsockopt};
    let linger = LINGER { l_onoff: 1, l_linger: 0 };
    // SAFETY: the stream owns the socket and linger stays live for its supplied size.
    unsafe { setsockopt(stream.as_raw_socket() as usize, SOL_SOCKET, SO_LINGER, (&raw const linger).cast(), std::mem::size_of::<LINGER>() as i32) };
}

/// The command line copied from a process the caller has opened.
#[cfg(windows)]
fn command_line_handle(handle: HANDLE) -> Option<String> {
    use windows_sys::Wdk::System::Threading::{NtQueryInformationProcess, ProcessCommandLineInformation};
    use windows_sys::Win32::Foundation::UNICODE_STRING;
    let mut size = 0;
    // SAFETY: the size query writes only the supplied length; no output buffer is supplied.
    unsafe { NtQueryInformationProcess(handle, ProcessCommandLineInformation, std::ptr::null_mut(), 0, &mut size) };
    if size < std::mem::size_of::<UNICODE_STRING>() as u32 || size > 1 << 20 {
        return None;
    }
    let mut buffer = vec![0usize; (size as usize).div_ceil(std::mem::size_of::<usize>())];
    // SAFETY: the aligned allocation holds at least size bytes and remains live while its returned string is copied.
    unsafe {
        if NtQueryInformationProcess(handle, ProcessCommandLineInformation, buffer.as_mut_ptr().cast(), size, &mut size) < 0 {
            return None;
        }
        let text = &*buffer.as_ptr().cast::<UNICODE_STRING>();
        let start = text.Buffer as usize;
        let base = buffer.as_ptr() as usize;
        let end = base.checked_add(buffer.len() * std::mem::size_of::<usize>())?;
        let len = usize::from(text.Length);
        if len == 0 || !len.is_multiple_of(2) || !start.is_multiple_of(2) || start < base || start.checked_add(len)? > end {
            return None;
        }
        Some(String::from_utf16_lossy(std::slice::from_raw_parts(text.Buffer, len / 2)))
    }
}

/// The command line of a running process, when its handle can be queried.
#[cfg(windows)]
pub fn command_line(pid: u32) -> Option<String> {
    // SAFETY: the opened process handle is checked and closed once after the query.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let text = command_line_handle(handle);
        CloseHandle(handle);
        text
    }
}

/// The one other process owning an established TCP connection between these ports.
#[cfg(windows)]
pub fn tcp_pid(port: u16, hub: u16) -> Option<u32> {
    use windows_sys::Win32::Foundation::{ERROR_INSUFFICIENT_BUFFER, NO_ERROR};
    use windows_sys::Win32::NetworkManagement::IpHelper::*;
    use windows_sys::Win32::Networking::WinSock::{AF_INET, AF_INET6};
    let mut owners = Vec::new();
    for family in [AF_INET, AF_INET6] {
        let mut size = 0;
        // SAFETY: the first call writes the required size, without an output buffer.
        let status = unsafe { GetExtendedTcpTable(std::ptr::null_mut(), &mut size, 0, u32::from(family), TCP_TABLE_OWNER_PID_ALL, 0) };
        if status != ERROR_INSUFFICIENT_BUFFER && status != NO_ERROR {
            return None;
        }
        let mut table = Vec::<u32>::new();
        let mut ready = false;
        for _ in 0..3 {
            if !(4..=16 << 20).contains(&size) {
                return None;
            }
            table.resize((size as usize).div_ceil(4), 0);
            // SAFETY: the allocation is aligned for either row type and holds at least size bytes.
            let status = unsafe { GetExtendedTcpTable(table.as_mut_ptr().cast(), &mut size, 0, u32::from(family), TCP_TABLE_OWNER_PID_ALL, 0) };
            if status == NO_ERROR {
                ready = true;
                break;
            }
            if status != ERROR_INSUFFICIENT_BUFFER {
                return None;
            }
        }
        if !ready {
            return None;
        }
        let bytes = table.len() * 4;
        let count = table[0] as usize;
        let (offset, row_size) = if family == AF_INET {
            (std::mem::offset_of!(MIB_TCPTABLE_OWNER_PID, table), std::mem::size_of::<MIB_TCPROW_OWNER_PID>())
        } else {
            (std::mem::offset_of!(MIB_TCP6TABLE_OWNER_PID, table), std::mem::size_of::<MIB_TCP6ROW_OWNER_PID>())
        };
        if offset.checked_add(count.checked_mul(row_size)?)? > bytes {
            return None;
        }
        for index in 0..count {
            // SAFETY: count and row bounds were checked against the live aligned allocation.
            let (state, local, remote, pid) = unsafe {
                let row = table.as_ptr().cast::<u8>().add(offset + index * row_size);
                if family == AF_INET {
                    let row = &*row.cast::<MIB_TCPROW_OWNER_PID>();
                    (row.dwState, row.dwLocalPort, row.dwRemotePort, row.dwOwningPid)
                } else {
                    let row = &*row.cast::<MIB_TCP6ROW_OWNER_PID>();
                    (row.dwState, row.dwLocalPort, row.dwRemotePort, row.dwOwningPid)
                }
            };
            if state == MIB_TCP_STATE_ESTAB as u32 && u16::from_be(local as u16) == port && u16::from_be(remote as u16) == hub && pid != std::process::id() {
                owners.push(pid);
            }
        }
    }
    match owners.as_slice() {
        [pid] => Some(*pid),
        _ => None,
    }
}

/// The current account's profile directory, read from its access token.
#[cfg(windows)]
pub fn account_home() -> Option<PathBuf> {
    use windows_sys::Win32::Security::TOKEN_QUERY;
    use windows_sys::Win32::UI::Shell::GetUserProfileDirectoryW;
    let mut token = std::ptr::null_mut();
    // SAFETY: the token is opened for queries, checked, and closed once; the output buffer is live for its capacity.
    unsafe {
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return None;
        }
        let mut buffer = [0u16; 32768];
        let mut size = buffer.len() as u32;
        let ok = GetUserProfileDirectoryW(token, buffer.as_mut_ptr(), &mut size) != 0;
        CloseHandle(token);
        ok.then(|| PathBuf::from(String::from_utf16_lossy(&buffer[..size.saturating_sub(1) as usize])))
    }
}

/// The account's own environment (user and system variables from the registry), not the one this process inherited.
#[cfg(windows)]
pub fn account_environment() -> Option<Vec<(String, String)>> {
    use windows_sys::Win32::Security::{TOKEN_DUPLICATE, TOKEN_IMPERSONATE, TOKEN_QUERY};
    use windows_sys::Win32::System::Environment::{CreateEnvironmentBlock, DestroyEnvironmentBlock};
    let mut token = std::ptr::null_mut();
    let mut block = std::ptr::null_mut();
    // SAFETY: the token is checked and closed once; the block is read up to its double NUL and destroyed once.
    unsafe {
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_DUPLICATE | TOKEN_IMPERSONATE, &mut token) == 0 {
            return None;
        }
        let ok = CreateEnvironmentBlock(&mut block, token, 0) != 0;
        CloseHandle(token);
        if !ok {
            return None;
        }
        let mut vars = Vec::new();
        let mut at = block.cast::<u16>();
        while *at != 0 {
            let mut len = 0;
            while *at.add(len) != 0 {
                len += 1;
            }
            let entry = String::from_utf16_lossy(std::slice::from_raw_parts(at, len));
            // An entry such as `=C:=C:\` holds a drive's current folder, not a variable.
            if let Some((key, value)) = entry.split_once('=').filter(|(key, _)| !key.is_empty()) {
                vars.push((key.to_string(), value.to_string()));
            }
            at = at.add(len + 1);
        }
        DestroyEnvironmentBlock(block);
        Some(vars)
    }
}

/// The argument words of a running process, parsed with the Windows command-line rules.
#[cfg(windows)]
pub fn process_args(pid: u32) -> Option<Vec<String>> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::UI::Shell::CommandLineToArgvW;
    let text: Vec<u16> = command_line(pid)?.encode_utf16().chain(Some(0)).collect();
    let mut count = 0;
    // SAFETY: text is terminated; the returned allocation is read for count entries and freed once.
    unsafe {
        let words = CommandLineToArgvW(text.as_ptr(), &mut count);
        if words.is_null() {
            return None;
        }
        let mut args = Vec::new();
        for word in std::slice::from_raw_parts(words, count as usize) {
            let mut len = 0;
            while *word.add(len) != 0 {
                len += 1;
            }
            args.push(String::from_utf16_lossy(std::slice::from_raw_parts(*word, len)));
        }
        LocalFree(words.cast());
        Some(args)
    }
}

/// Whether an executable is a terminal in a system or account installation folder. Shells are never terminals: an orphaned
/// one would let an agent's tool pass as the person.
#[cfg(windows)]
pub fn terminal(exe: &Path, home: Option<&Path>) -> bool {
    let name = exe.file_stem().and_then(|n| n.to_str()).unwrap_or_default().to_ascii_lowercase();
    if !["herdr", "herdr-app", "herdr-core", "windowsterminal", "openconsole", "wezterm-gui", "alacritty"].contains(&name.as_str()) {
        return false;
    }
    let normalize = |p: &Path| {
        let text = p.to_string_lossy().replace('/', "\\").to_ascii_lowercase();
        text.strip_prefix("\\\\?\\").unwrap_or(&text).to_string()
    };
    // A `..` could climb out of an installation folder the comparison below trusts.
    if exe.components().any(|c| matches!(c, std::path::Component::ParentDir)) {
        return false;
    }
    let exe = PathBuf::from(normalize(exe));
    let own = home.is_some_and(|h| {
        [".local/bin", ".cargo/bin", "AppData/Local/Programs", "AppData/Local/Microsoft/WindowsApps"].iter().any(|dir| exe.starts_with(normalize(&h.join(dir))))
    });
    let mut buffer = [0u16; 32768];
    // SAFETY: the buffer is writable for the capacity supplied to GetWindowsDirectoryW.
    let len = unsafe { windows_sys::Win32::System::SystemInformation::GetWindowsDirectoryW(buffer.as_mut_ptr(), buffer.len() as u32) } as usize;
    if len == 0 || len >= buffer.len() {
        return false;
    }
    let windows = PathBuf::from(normalize(Path::new(&String::from_utf16_lossy(&buffer[..len]))));
    // Direct children only: System32 has writable subfolders such as spool\drivers\color.
    let system = exe.parent() == Some(windows.join("system32").as_path());
    let managed = windows.parent().is_some_and(|root| ["program files", "program files (x86)"].iter().any(|dir| exe.starts_with(root.join(dir))));
    own || system || managed
}

/// The volume and file id of a file, kept across renames and changed by replacement.
#[cfg(windows)]
pub fn file_identity(path: &Path) -> Option<(u64, u64)> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle};
    let file = std::fs::File::open(path).ok()?;
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    // SAFETY: file owns the queried handle and info is a live output structure.
    (unsafe { GetFileInformationByHandle(file.as_raw_handle() as HANDLE, &mut info) } != 0)
        .then_some((u64::from(info.dwVolumeSerialNumber), (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow)))
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    /// The child half of the test below: installs the handler, says it is ready, and waits to be broken.
    fn shutdown_child(dir: &Path) {
        let marker = dir.join("handled");
        on_console_shutdown(move || {
            let _ = std::fs::write(&marker, "");
            std::process::exit(0);
        });
        std::fs::write(dir.join("ready"), "").unwrap();
        std::thread::sleep(std::time::Duration::from_secs(30));
        std::process::exit(3);
    }

    #[test]
    fn a_console_break_runs_the_shutdown_handler_and_the_process_exits_cleanly() {
        use windows_sys::Win32::System::Console::{AllocConsole, CTRL_BREAK_EVENT, GenerateConsoleCtrlEvent, GetConsoleProcessList};
        if let Some(dir) = std::env::var_os("COCKPIT_SHUTDOWN_CHILD") {
            shutdown_child(Path::new(&dir));
        }
        let dir = tempfile::tempdir().unwrap();
        // SAFETY: the pid list is a live local; AllocConsole only gives a console to a process that has none.
        unsafe {
            let mut list = [0u32; 1];
            if GetConsoleProcessList(list.as_mut_ptr(), 1) == 0 {
                AllocConsole();
            }
        }
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "platform::tests::a_console_break_runs_the_shutdown_handler_and_the_process_exits_cleanly", "--nocapture"])
            .env("COCKPIT_SHUTDOWN_CHILD", dir.path())
            .creation_flags(CREATE_NEW_PROCESS_GROUP)
            .spawn()
            .unwrap();
        let started = std::time::Instant::now();
        while !dir.path().join("ready").exists() && started.elapsed() < std::time::Duration::from_secs(10) {
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        assert!(dir.path().join("ready").exists(), "the child installed its handler");
        // SAFETY: a break event for the child's own process group.
        assert_ne!(unsafe { GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT, child.id()) }, 0, "{}", io::Error::last_os_error());
        let status = loop {
            if let Some(status) = child.try_wait().unwrap() {
                break status;
            }
            if started.elapsed() > std::time::Duration::from_secs(15) {
                let _ = child.kill();
                panic!("the child did not end after the break");
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        };
        assert_eq!(status.code(), Some(0));
        assert!(dir.path().join("handled").exists());
    }

    #[test]
    fn the_process_table_holds_this_process_with_its_memory_and_parent() {
        let me = processes().into_iter().find(|p| p.pid == std::process::id()).expect("this process is listed");
        assert!(me.rss_kb > 0 && me.ppid > 0 && me.cpu >= 0.0, "rss {} ppid {} cpu {}", me.rss_kb, me.ppid, me.cpu);
    }

    #[test]
    fn echo_goes_off_on_a_console_and_comes_back_and_a_pipe_is_left_alone() {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::System::Console::{ENABLE_ECHO_INPUT, GetConsoleMode};
        let mode = |h: HANDLE| {
            let mut mode = 0;
            // SAFETY: `mode` is a live local.
            (unsafe { GetConsoleMode(h, &mut mode) } != 0).then_some(mode)
        };
        let (pipe, _writer) = std::io::pipe().unwrap();
        assert!(EchoOff::on(pipe.as_raw_handle() as HANDLE).0.is_none());
        // Only a process with a console can open CONIN$; without one this half is checked by hand.
        let Ok(console) = OpenOptions::new().read(true).write(true).open("CONIN$") else { return };
        let handle = console.as_raw_handle() as HANDLE;
        let before = mode(handle).unwrap();
        let off = EchoOff::on(handle);
        assert_eq!(mode(handle).unwrap() & ENABLE_ECHO_INPUT, 0);
        drop(off);
        assert_eq!(mode(handle), Some(before));
    }

    #[test]
    fn liveness_checks_the_process_handle() {
        assert!(alive(u64::from(std::process::id())));
        assert!(!alive(0));
        assert!(!alive(u64::MAX));
    }

    #[test]
    fn executables_need_a_pathext_extension() {
        let dir = tempfile::tempdir().unwrap();
        let ext = extensions().into_iter().next().unwrap();
        let binary = dir.path().join(format!("cockpit{ext}"));
        std::fs::write(&binary, "").unwrap();
        assert!(executable(&binary));
        assert!(!executable(dir.path()));
        let plain = dir.path().join("cockpit");
        std::fs::write(&plain, "").unwrap();
        assert!(!executable(&plain));
        assert_eq!(exe_name("cockpit"), "cockpit.exe");
    }

    #[test]
    fn a_terminal_needs_an_installation_path_and_a_known_executable() {
        let home = Path::new(r"C:\acme");
        assert!(terminal(&home.join("AppData/Local/Programs/herdr-core/herdr-core.exe"), Some(home)));
        assert!(!terminal(&home.join("Downloads/herdr-core.exe"), Some(home)));
        assert!(!terminal(&home.join(".local/bin/claude.exe"), Some(home)));
    }

    #[test]
    fn shell_search_rejects_wsl_paths() {
        let root = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
        assert!(wsl_path(&PathBuf::from(root).join("System32")));
        assert!(wsl_path(Path::new("C:/acme/WindowsApps")));
        assert!(!wsl_path(Path::new("C:/acme/Git/usr/bin")));
    }

    fn wait_dead(pid: u64) -> bool {
        let started = std::time::Instant::now();
        while started.elapsed() < std::time::Duration::from_secs(3) {
            if !alive(pid) {
                return true;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        false
    }

    fn sleeper() -> std::process::Child {
        let mut cmd = Command::new("ping");
        cmd.args(["-n", "30", "127.0.0.1"]).stdout(std::process::Stdio::null());
        new_group(&mut cmd).spawn().unwrap()
    }

    #[test]
    fn a_pid_with_another_start_time_is_not_alive_and_is_not_killed() {
        let mut child = sleeper();
        let pid = u64::from(child.id());
        let created = started(pid).unwrap();
        assert!(alive_since(pid, Some(created)));
        for other in [Some(created + 1), Some(0), None] {
            assert!(!alive_since(pid, other), "{other:?}");
        }
        signal_group_since(pid, true, Some(created + 1));
        signal_group_since(pid, true, Some(0));
        std::thread::sleep(std::time::Duration::from_millis(300));
        assert!(alive(pid), "a process with another start time was killed");
        signal_group_since(pid, true, Some(created));
        assert!(wait_dead(pid));
        let _ = child.wait();
    }

    #[test]
    fn terminate_and_graceful_signal_end_a_windowless_process() {
        let mut child = sleeper();
        terminate(u64::from(child.id()));
        assert!(wait_dead(u64::from(child.id())));
        let _ = child.wait();
        let mut child = sleeper();
        signal_group(u64::from(child.id()), false);
        assert!(wait_dead(u64::from(child.id())));
        let _ = child.wait();
    }

    const DETACH_PROBE: &str = "COCKPIT_TEST_DETACH_PROBE";

    #[test]
    fn detach_probe() {
        use windows_sys::Win32::System::Console::{GetConsoleProcessList, GetConsoleWindow};
        use windows_sys::Win32::UI::WindowsAndMessaging::IsWindowVisible;
        let Some(out) = std::env::var_os(DETACH_PROBE) else { return };
        // SAFETY: plain queries on this process's own console.
        let (attached, visible) = unsafe {
            let mut pids = [0u32; 4];
            let window = GetConsoleWindow();
            (GetConsoleProcessList(pids.as_mut_ptr(), 4) > 0, !window.is_null() && IsWindowVisible(window) != 0)
        };
        std::fs::write(out, format!("{attached} {visible}")).unwrap();
    }

    #[test]
    fn a_detached_child_has_a_console_but_no_visible_window() {
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("probe.txt");
        let mut cmd = Command::new(std::env::current_exe().unwrap());
        cmd.args(["platform::tests::detach_probe", "--exact", "--nocapture"]).env(DETACH_PROBE, &out);
        detach(&mut cmd).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
        assert!(cmd.status().unwrap().success());
        assert_eq!(std::fs::read_to_string(out).unwrap(), "true false");
    }

    #[test]
    fn quoting_follows_the_command_line_rules() {
        assert_eq!(quote(""), r#""""#);
        assert_eq!(quote("plain"), r#""plain""#);
        assert_eq!(quote(r"a\b"), r#""a\b""#);
        assert_eq!(quote(r"a\\"), r#""a\\\\""#);
        assert_eq!(quote(r#"a"b"#), r#""a\"b""#);
        assert_eq!(quote(r#"a\"b"#), r#""a\\\"b""#);
        assert_eq!(quote(r#"{"k":["v"]}"#), r#""{\"k\":[\"v\"]}""#);
    }

    #[test]
    fn a_powershell_word_doubles_every_quote_character_powershell_reads() {
        assert_eq!(ps_quote("a b"), "'a b'");
        assert_eq!(ps_quote("it's"), "'it''s'");
        assert_eq!(ps_quote("C:\\acme\\$x & 100%"), "'C:\\acme\\$x & 100%'");
        for quote in ['\u{2018}', '\u{2019}', '\u{201A}', '\u{201B}'] {
            assert_eq!(ps_quote(&format!("a{quote}b")), format!("'a{quote}{quote}b'"));
        }
    }

    #[test]
    fn quotes_inside_a_space_free_argument_reach_the_shell() {
        // Unquoted `$IFS` splits into words, so `echo` gets its argument only while the shell still sees the quotes.
        let out = args(&mut Command::new(shell()), ["-c", "echo$IFS\"a\""]).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "a");
    }

    #[test]
    fn a_process_that_exited_with_259_is_not_alive() {
        let mut child = Command::new("cmd").args(["/c", "exit 259"]).spawn().unwrap();
        let pid = u64::from(child.id());
        assert_eq!(child.wait().unwrap().code(), Some(259));
        assert!(!alive(pid));
    }

    fn read_pid(path: &Path) -> Option<u64> {
        std::fs::read_to_string(path).ok().and_then(|t| t.trim().parse().ok())
    }

    #[test]
    fn a_process_forked_at_the_first_line_is_still_in_the_job() {
        let dir = tempfile::tempdir().unwrap();
        for round in 0..10 {
            let file = dir.path().join(format!("winpid-{round}"));
            let body = format!("sleep 60 & cat /proc/$!/winpid > {}; sleep 60", file.to_string_lossy().replace('\\', "/"));
            let mut cmd = Command::new(shell());
            args(&mut cmd, ["-c", &body]).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
            let mut child = spawn_in_job(&mut cmd).unwrap();
            let run = u64::from(child.id());
            let started = std::time::Instant::now();
            let forked = loop {
                if let Some(pid) = read_pid(&file) {
                    break pid;
                }
                assert!(started.elapsed() < std::time::Duration::from_secs(10), "round {round}: the run never forked");
                std::thread::sleep(std::time::Duration::from_millis(20));
            };
            signal_group(run, true);
            assert!(wait_dead(run), "round {round}: the run outlived its stop");
            assert!(wait_dead(forked), "round {round}: the fork outlived its stop");
            let _ = child.wait();
        }
    }

    const INHERIT_PROBE: &str = "COCKPIT_TEST_INHERIT_PROBE";

    #[test]
    fn inherit_probe() {
        if std::env::var_os(INHERIT_PROBE).is_none() {
            return;
        }
        let mut detached = Command::new("cmd");
        detached.args(["/c", "exit 0"]).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
        assert!(detach(&mut detached).status().unwrap().success());
        Command::new("cmd").args(["/c", "echo explicit"]).stdout(std::process::Stdio::inherit()).status().unwrap();
        Command::new("cmd").args(["/c", "echo implicit"]).status().unwrap();
    }

    #[test]
    fn a_detached_spawn_leaves_later_children_their_parents_stdout() {
        let out = Command::new(std::env::current_exe().unwrap())
            .args(["platform::tests::inherit_probe", "--exact", "--nocapture"])
            .env(INHERIT_PROBE, "1")
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&out.stdout);
        assert!(text.contains("explicit") && text.contains("implicit"), "stdout was {text:?}");
    }
}
