//! macOS power and process-responsibility helpers shared by the app and its
//! daemon/CLI tools:
//!
//! - `set_utility_qos` / `set_background_qos`: route background watcher threads
//!   onto Apple Silicon efficiency cores with macOS timer coalescing.
//! - `DisclaimCmd`: spawn child process trees (`tmux` server, `crew-sync`,
//!   `crew-board-intent`, recipes) with `responsibility_spawnattrs_setdisclaim`
//!   so macOS does not attribute a user session's Rosetta/Intel binaries, TCC
//!   prompts, or child energy impact back to `Regatta.app`.
//!
//! On non-macOS targets, QoS calls are no-ops and `DisclaimCmd` delegates to
//! `std::process::Command`.

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::io;
use std::os::fd::RawFd;
use std::path::PathBuf;
use std::process::Output;

/// Put the current thread in macOS Utility QoS (E-cores, timer coalescing).
/// Suitable for responsive background workers like the event hub and board builder.
pub fn set_utility_qos() {
    #[cfg(target_os = "macos")]
    set_qos(0x11); // QOS_CLASS_UTILITY
}

/// Put the current thread in macOS Background QoS (E-cores, aggressive timer
/// coalescing). Suitable for periodic watchers (`sync_watch`, `pr_watch`, etc.).
pub fn set_background_qos() {
    #[cfg(target_os = "macos")]
    set_qos(0x09); // QOS_CLASS_BACKGROUND
}

#[cfg(target_os = "macos")]
fn set_qos(qos_class: u32) {
    extern "C" {
        fn pthread_set_qos_class_self_np(qos_class: u32, relative_priority: libc::c_int) -> libc::c_int;
    }
    // SAFETY: valid QoS class constant and relative_priority 0 on current thread.
    unsafe {
        let _ = pthread_set_qos_class_self_np(qos_class, 0);
    }
}

/// How one standard stream of a `DisclaimCmd` child is wired.
#[derive(Clone, Copy, Debug)]
enum FdMode {
    Inherit,
    Null,
    Dup(RawFd),
}

/// A command spawned with macOS `responsibility_spawnattrs_setdisclaim(1)`.
pub struct DisclaimCmd {
    program: OsString,
    args: Vec<OsString>,
    cwd: Option<PathBuf>,
    env: BTreeMap<OsString, OsString>,
    stdin: FdMode,
    stdout: FdMode,
    stderr: FdMode,
    setsid: bool,
    pgroup: bool,
}

impl DisclaimCmd {
    pub fn new(program: impl Into<OsString>) -> Self {
        let env = std::env::vars_os().collect();
        DisclaimCmd {
            program: program.into(),
            args: Vec::new(),
            cwd: None,
            env,
            stdin: FdMode::Inherit,
            stdout: FdMode::Inherit,
            stderr: FdMode::Inherit,
            setsid: false,
            pgroup: false,
        }
    }

    pub fn arg(&mut self, a: impl Into<OsString>) -> &mut Self {
        self.args.push(a.into());
        self
    }

    pub fn args<I, S>(&mut self, iter: I) -> &mut Self
    where
        I: IntoIterator<Item = S>,
        S: Into<OsString>,
    {
        for a in iter {
            self.args.push(a.into());
        }
        self
    }

    pub fn current_dir(&mut self, dir: impl Into<PathBuf>) -> &mut Self {
        self.cwd = Some(dir.into());
        self
    }

    pub fn env(&mut self, k: impl Into<OsString>, v: impl Into<OsString>) -> &mut Self {
        self.env.insert(k.into(), v.into());
        self
    }

    pub fn env_remove(&mut self, k: impl AsRef<std::ffi::OsStr>) -> &mut Self {
        self.env.remove(k.as_ref());
        self
    }

    pub fn env_remove_if(&mut self, mut pred: impl FnMut(&str) -> bool) -> &mut Self {
        self.env.retain(|k, _| !pred(&k.to_string_lossy()));
        self
    }

    pub fn stdin_null(&mut self) -> &mut Self {
        self.stdin = FdMode::Null;
        self
    }

    pub fn stdout_null(&mut self) -> &mut Self {
        self.stdout = FdMode::Null;
        self
    }

    pub fn stderr_null(&mut self) -> &mut Self {
        self.stderr = FdMode::Null;
        self
    }

    pub fn stderr_fd(&mut self, fd: RawFd) -> &mut Self {
        self.stderr = FdMode::Dup(fd);
        self
    }

    pub fn setsid(&mut self) -> &mut Self {
        self.setsid = true;
        self
    }

    /// Place the child in its own process group (`pgroup = 0`).
    pub fn pgroup(&mut self) -> &mut Self {
        self.pgroup = true;
        self
    }

    /// Spawn the child disclaimed and return its PID. Caller must reap it (or
    /// use `spawn_reaped` / `output`).
    pub fn spawn_pid(&self) -> io::Result<u32> {
        #[cfg(target_os = "macos")]
        {
            mac_spawn(self)
        }
        #[cfg(not(target_os = "macos"))]
        {
            let child = self.to_std_command()?.spawn()?;
            let pid = child.id();
            std::mem::forget(child);
            Ok(pid)
        }
    }

    /// Spawn the child disclaimed and reap it on a background thread when it exits.
    pub fn spawn_reaped(&self) -> io::Result<u32> {
        #[cfg(target_os = "macos")]
        {
            let pid = mac_spawn(self)?;
            std::thread::spawn(move || {
                set_background_qos();
                let _ = wait_pid(pid as libc::pid_t);
            });
            Ok(pid)
        }
        #[cfg(not(target_os = "macos"))]
        {
            let mut child = self.to_std_command()?.spawn()?;
            let pid = child.id();
            std::thread::spawn(move || {
                let _ = child.wait();
            });
            Ok(pid)
        }
    }

    /// Spawn disclaimed, capture stdout and stderr, wait for exit, and return `Output`.
    pub fn output(&self) -> io::Result<Output> {
        #[cfg(target_os = "macos")]
        {
            mac_output(self)
        }
        #[cfg(not(target_os = "macos"))]
        {
            self.to_std_command()?.output()
        }
    }

    #[cfg(not(target_os = "macos"))]
    fn to_std_command(&self) -> io::Result<std::process::Command> {
        use std::os::fd::FromRawFd;
        use std::os::unix::process::CommandExt;
        use std::process::Stdio;
        let mut c = std::process::Command::new(&self.program);
        c.args(&self.args).env_clear().envs(&self.env);
        if self.setsid {
            // SAFETY: setsid is async-signal-safe and touches only the child.
            unsafe {
                c.pre_exec(|| {
                    if libc::setsid() < 0 {
                        return Err(io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
        } else if self.pgroup {
            c.process_group(0);
        }
        if let Some(d) = &self.cwd {
            c.current_dir(d);
        }
        let wire = |m: FdMode| -> io::Result<Stdio> {
            match m {
                FdMode::Inherit => Ok(Stdio::inherit()),
                FdMode::Null => Ok(Stdio::null()),
                FdMode::Dup(fd) => {
                    // SAFETY: dup produces a fresh owned fd for Stdio.
                    let n = unsafe { libc::dup(fd) };
                    if n < 0 {
                        Err(io::Error::last_os_error())
                    } else {
                        Ok(unsafe { Stdio::from_raw_fd(n) })
                    }
                }
            }
        };
        c.stdin(wire(self.stdin)?).stdout(wire(self.stdout)?).stderr(wire(self.stderr)?);
        Ok(c)
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use super::{DisclaimCmd, FdMode};
    use std::ffi::{CString, OsStr, OsString};
    use std::io::{self, Read};
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::process::ExitStatusExt;
    use std::path::{Path, PathBuf};
    use std::process::{ExitStatus, Output};
    use std::sync::OnceLock;

    const POSIX_SPAWN_SETPGROUP: libc::c_short = 0x0002;
    const POSIX_SPAWN_SETSID: libc::c_short = 0x0400;
    const POSIX_SPAWN_CLOEXEC_DEFAULT: libc::c_short = 0x4000;

    extern "C" {
        fn posix_spawn_file_actions_addchdir_np(
            actions: *mut libc::posix_spawn_file_actions_t,
            path: *const libc::c_char,
        ) -> libc::c_int;
        fn posix_spawn_file_actions_addinherit_np(
            actions: *mut libc::posix_spawn_file_actions_t,
            filedes: libc::c_int,
        ) -> libc::c_int;
    }

    type DisclaimFn = unsafe extern "C" fn(*mut libc::posix_spawnattr_t, libc::c_int) -> libc::c_int;

    fn disclaim_fn() -> Option<DisclaimFn> {
        static FN: OnceLock<Option<DisclaimFn>> = OnceLock::new();
        *FN.get_or_init(|| {
            let name = c"responsibility_spawnattrs_setdisclaim";
            // SAFETY: dlsym on RTLD_DEFAULT with a NUL-terminated symbol name.
            let ptr = unsafe { libc::dlsym(libc::RTLD_DEFAULT, name.as_ptr()) };
            if ptr.is_null() {
                None
            } else {
                // SAFETY: libSystem's responsibility_spawnattrs_setdisclaim matches DisclaimFn.
                Some(unsafe { std::mem::transmute::<*mut libc::c_void, DisclaimFn>(ptr) })
            }
        })
    }

    fn cstr(s: &OsStr) -> io::Result<CString> {
        CString::new(s.as_bytes()).map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "interior NUL byte"))
    }

    fn resolve_program(prog: &OsStr, path_env: Option<&OsStr>) -> PathBuf {
        let p = Path::new(prog);
        if prog.as_bytes().contains(&b'/') {
            return p.to_path_buf();
        }
        if let Some(paths) = path_env {
            for dir in std::env::split_paths(paths) {
                let cand = dir.join(p);
                if cand.is_file()
                    && CString::new(cand.as_os_str().as_bytes())
                        // SAFETY: cstr is NUL-terminated; access(X_OK) checks execute permission.
                        .is_ok_and(|c| unsafe { libc::access(c.as_ptr(), libc::X_OK) == 0 })
                {
                    return cand;
                }
            }
        }
        p.to_path_buf()
    }

    fn make_pipe() -> io::Result<(OwnedFd, OwnedFd)> {
        let mut fds = [0 as libc::c_int; 2];
        // SAFETY: valid 2-element array for pipe(2).
        if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: fds[0] and fds[1] are newly created pipe descriptors.
        unsafe {
            libc::fcntl(fds[0], libc::F_SETFD, libc::FD_CLOEXEC);
            libc::fcntl(fds[1], libc::F_SETFD, libc::FD_CLOEXEC);
            Ok((OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])))
        }
    }

    pub(super) fn wait_pid(pid: libc::pid_t) -> io::Result<ExitStatus> {
        let mut status: libc::c_int = 0;
        loop {
            // SAFETY: waitpid on a valid child pid with writable status.
            let r = unsafe { libc::waitpid(pid, &mut status, 0) };
            if r < 0 {
                let e = io::Error::last_os_error();
                if e.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(e);
            }
            return Ok(ExitStatus::from_raw(status));
        }
    }

    struct SpawnGuard {
        attr: libc::posix_spawnattr_t,
        actions: libc::posix_spawn_file_actions_t,
    }
    impl Drop for SpawnGuard {
        fn drop(&mut self) {
            // SAFETY: both fields were initialized before creating SpawnGuard.
            unsafe {
                libc::posix_spawnattr_destroy(&mut self.attr);
                libc::posix_spawn_file_actions_destroy(&mut self.actions);
            }
        }
    }

    fn spawn_with(cmd: &DisclaimCmd, stdin: FdMode, stdout: FdMode, stderr: FdMode) -> io::Result<u32> {
        let resolved = resolve_program(&cmd.program, cmd.env.get(OsStr::new("PATH")).map(OsString::as_os_str));
        let prog_c = cstr(resolved.as_os_str())?;

        let mut argv_c = Vec::with_capacity(cmd.args.len() + 1);
        argv_c.push(cstr(&cmd.program)?);
        for a in &cmd.args {
            argv_c.push(cstr(a)?);
        }
        let mut argv_p: Vec<*mut libc::c_char> = argv_c.iter().map(|s| s.as_ptr() as *mut libc::c_char).collect();
        argv_p.push(std::ptr::null_mut());

        let mut env_c = Vec::with_capacity(cmd.env.len());
        for (k, v) in &cmd.env {
            let mut kv = k.as_bytes().to_vec();
            kv.push(b'=');
            kv.extend_from_slice(v.as_bytes());
            env_c.push(CString::new(kv).map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "interior NUL in env"))?);
        }
        let mut env_p: Vec<*mut libc::c_char> = env_c.iter().map(|s| s.as_ptr() as *mut libc::c_char).collect();
        env_p.push(std::ptr::null_mut());

        let mut attr: libc::posix_spawnattr_t = std::ptr::null_mut();
        let mut actions: libc::posix_spawn_file_actions_t = std::ptr::null_mut();
        // SAFETY: initialize attr and file actions before wrapping in Drop guard.
        unsafe {
            let rc = libc::posix_spawnattr_init(&mut attr);
            if rc != 0 {
                return Err(io::Error::from_raw_os_error(rc));
            }
            let rc = libc::posix_spawn_file_actions_init(&mut actions);
            if rc != 0 {
                libc::posix_spawnattr_destroy(&mut attr);
                return Err(io::Error::from_raw_os_error(rc));
            }
        }
        let mut guard = SpawnGuard { attr, actions };

        let mut flags = POSIX_SPAWN_CLOEXEC_DEFAULT;
        if cmd.setsid {
            flags |= POSIX_SPAWN_SETSID;
        }
        if cmd.pgroup {
            flags |= POSIX_SPAWN_SETPGROUP;
        }
        // SAFETY: guard owns valid initialized attr/actions.
        unsafe {
            let rc = libc::posix_spawnattr_setflags(&mut guard.attr, flags);
            if rc != 0 {
                return Err(io::Error::from_raw_os_error(rc));
            }
            if cmd.pgroup {
                let rc = libc::posix_spawnattr_setpgroup(&mut guard.attr, 0);
                if rc != 0 {
                    return Err(io::Error::from_raw_os_error(rc));
                }
            }
            if let Some(f) = disclaim_fn() {
                let _ = f(&mut guard.attr, 1);
            }
            if let Some(dir) = &cmd.cwd {
                let dc = cstr(dir.as_os_str())?;
                let rc = posix_spawn_file_actions_addchdir_np(&mut guard.actions, dc.as_ptr());
                if rc != 0 {
                    return Err(io::Error::from_raw_os_error(rc));
                }
            }
            for (target, mode, oflag) in [
                (0, stdin, libc::O_RDONLY),
                (1, stdout, libc::O_WRONLY),
                (2, stderr, libc::O_WRONLY),
            ] {
                let rc = match mode {
                    FdMode::Inherit => posix_spawn_file_actions_addinherit_np(&mut guard.actions, target),
                    FdMode::Null => libc::posix_spawn_file_actions_addopen(&mut guard.actions, target, c"/dev/null".as_ptr(), oflag, 0),
                    FdMode::Dup(fd) => libc::posix_spawn_file_actions_adddup2(&mut guard.actions, fd, target),
                };
                if rc != 0 {
                    return Err(io::Error::from_raw_os_error(rc));
                }
            }
            let mut pid: libc::pid_t = 0;
            let rc = if resolved.as_os_str().as_bytes().contains(&b'/') {
                libc::posix_spawn(&mut pid, prog_c.as_ptr(), &guard.actions, &guard.attr, argv_p.as_ptr(), env_p.as_ptr())
            } else {
                libc::posix_spawnp(&mut pid, prog_c.as_ptr(), &guard.actions, &guard.attr, argv_p.as_ptr(), env_p.as_ptr())
            };
            if rc != 0 {
                return Err(io::Error::from_raw_os_error(rc));
            }
            Ok(pid as u32)
        }
    }

    pub(super) fn mac_spawn(cmd: &DisclaimCmd) -> io::Result<u32> {
        spawn_with(cmd, cmd.stdin, cmd.stdout, cmd.stderr)
    }

    pub(super) fn mac_output(cmd: &DisclaimCmd) -> io::Result<Output> {
        let (out_r, out_w) = make_pipe()?;
        let (err_r, err_w) = make_pipe()?;
        let pid = spawn_with(cmd, cmd.stdin, FdMode::Dup(out_w.as_raw_fd()), FdMode::Dup(err_w.as_raw_fd()))?;
        drop(out_w);
        drop(err_w);
        let mut out_file = std::fs::File::from(out_r);
        let mut err_file = std::fs::File::from(err_r);
        let err_t = std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = err_file.read_to_end(&mut buf);
            buf
        });
        let mut stdout = Vec::new();
        let _ = out_file.read_to_end(&mut stdout);
        let stderr = err_t.join().unwrap_or_default();
        let status = wait_pid(pid as libc::pid_t)?;
        Ok(Output { status, stdout, stderr })
    }
}

#[cfg(target_os = "macos")]
use mac::{mac_output, mac_spawn, wait_pid};

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn disclaimed_child_becomes_its_own_responsible_process() {
        extern "C" {
            fn responsibility_get_pid_responsible_for_pid(pid: libc::pid_t) -> libc::pid_t;
        }
        let mut cmd = DisclaimCmd::new("/bin/sleep");
        cmd.arg("10").stdin_null().stdout_null().stderr_null();
        let pid = cmd.spawn_pid().expect("spawn disclaimed sleep");
        // SAFETY: read-only responsibility query for our own child pid.
        let resp = unsafe { responsibility_get_pid_responsible_for_pid(pid as libc::pid_t) };
        // SAFETY: clean up our own test child.
        unsafe {
            libc::kill(pid as libc::pid_t, libc::SIGKILL);
        }
        let _ = wait_pid(pid as libc::pid_t);
        assert_eq!(resp, pid as libc::pid_t, "disclaimed child must own its own responsibility, not inherit parent");
    }

    #[test]
    fn disclaimed_output_captures_stdout_and_respects_cwd() {
        let dir = std::fs::canonicalize(std::env::temp_dir()).unwrap();
        let mut cmd = DisclaimCmd::new("/bin/pwd");
        cmd.current_dir(&dir).stdin_null();
        let out = cmd.output().expect("run pwd");
        assert!(out.status.success());
        let got = String::from_utf8_lossy(&out.stdout).trim().to_string();
        assert_eq!(Path::new(&got), dir.as_path());
    }

    #[test]
    fn qos_helpers_run_cleanly() {
        std::thread::spawn(|| {
            set_utility_qos();
            set_background_qos();
        })
        .join()
        .unwrap();
    }

    #[test]
    fn resolve_program_skips_non_executable_files_on_path() {
        let base = std::env::temp_dir().join(format!("sx-macos-path-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        // A regular non-executable file named `pwd` in an earlier PATH dir must
        // be skipped so `/bin/pwd` is found instead of failing with EACCES.
        std::fs::write(base.join("pwd"), "#!/bin/sh\n").unwrap();
        let path = format!("{}:/bin", base.display());
        let mut cmd = DisclaimCmd::new("pwd");
        cmd.env("PATH", path).stdin_null();
        let out = cmd.output().expect("skip non-executable pwd and run /bin/pwd");
        let _ = std::fs::remove_dir_all(&base);
        assert!(out.status.success());
    }
}
