//! Process creation identity on macOS.

pub fn identity(pid: i32) -> Option<String> {
    use std::ffi::CStr;
    use std::mem::MaybeUninit;
    use std::ptr;
    use std::sync::OnceLock;

    fn boot_session() -> Option<String> {
        let mut buffer = [0u8; 37]; // UUID plus terminating NUL
        let mut length = buffer.len();
        // SAFETY: The name is NUL terminated and the output pointers describe
        // a writable buffer and its capacity. The null input makes it read-only.
        let status = unsafe {
            libc::sysctlbyname(
                c"kern.bootsessionuuid".as_ptr(),
                buffer.as_mut_ptr().cast(),
                &mut length,
                ptr::null_mut(),
                0,
            )
        };
        if status != 0 {
            return None;
        }
        let session = CStr::from_bytes_with_nul(buffer.get(..length)?).ok()?;
        Some(session.to_str().ok()?.to_ascii_lowercase())
    }

    static BOOT_SESSION: OnceLock<Option<String>> = OnceLock::new();
    let boot = BOOT_SESSION.get_or_init(boot_session).as_deref()?;
    let mut usage = MaybeUninit::<libc::rusage_info_v0>::zeroed();
    // SAFETY: RUSAGE_INFO_V0 writes a rusage_info_v0. The API declares
    // rusage_info_t* because its output type depends on the selected flavor.
    let status = unsafe { libc::proc_pid_rusage(pid, libc::RUSAGE_INFO_V0, usage.as_mut_ptr().cast()) };
    if status != 0 {
        return None;
    }
    // SAFETY: A successful call writes the requested structure.
    let birth = unsafe { usage.assume_init() }.ri_proc_start_abstime;
    (birth != 0).then(|| format!("darwin:{boot}:{birth}"))
}
