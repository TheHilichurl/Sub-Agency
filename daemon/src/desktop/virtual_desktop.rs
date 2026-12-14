use std::ffi::c_void;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(C)]
pub struct Guid {
    pub data1: u32,
    pub data2: u16,
    pub data3: u16,
    pub data4: [u8; 8],
}

#[derive(Debug, Clone)]
pub struct IsolationResult {
    pub windows_adjusted: usize,
    pub windows_moved: usize,
    pub fallback_warning: Option<String>,
}

pub struct VirtualDesktopManager;

impl VirtualDesktopManager {
    /// Ensures browser windows for `pid` are sized at `width x height` (never minimized)
    /// and moved to `virtual_desktop_index` (0-based, e.g., 1 = second desktop).
    pub fn isolate_process_windows(
        pid: u32,
        width: i32,
        height: i32,
        virtual_desktop_index: usize,
    ) -> IsolationResult {
        #[cfg(windows)]
        {
            win32::isolate_process_windows_win32(pid, width, height, virtual_desktop_index)
        }
        #[cfg(not(windows))]
        {
            let _ = (pid, width, height, virtual_desktop_index);
            IsolationResult {
                windows_adjusted: 0,
                windows_moved: 0,
                fallback_warning: Some("Virtual Desktop isolation is only supported on Windows".into()),
            }
        }
    }

    pub fn parse_virtual_desktop_guids(raw: &[u8]) -> Vec<Guid> {
        let mut out = Vec::new();
        for chunk in raw.chunks_exact(16) {
            let data1 = u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
            let data2 = u16::from_le_bytes([chunk[4], chunk[5]]);
            let data3 = u16::from_le_bytes([chunk[6], chunk[7]]);
            let mut data4 = [0u8; 8];
            data4.copy_from_slice(&chunk[8..16]);
            out.push(Guid {
                data1,
                data2,
                data3,
                data4,
            });
        }
        out
    }
}

#[cfg(windows)]
mod win32 {
    use super::*;
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{BOOL, HWND, LPARAM, TRUE};
    use windows_sys::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_APARTMENTTHREADED,
    };
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindowThreadProcessId, IsIconic, IsWindowVisible, SetWindowPos,
        ShowWindow, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOZORDER, SW_RESTORE,
    };

    const CLSID_VIRTUAL_DESKTOP_MANAGER: Guid = Guid {
        data1: 0xaa509086,
        data2: 0x5ca9,
        data3: 0x4c25,
        data4: [0x8f, 0x95, 0x58, 0x9d, 0x3c, 0x07, 0xb4, 0x8a],
    };

    const IID_IVIRTUAL_DESKTOP_MANAGER: Guid = Guid {
        data1: 0xa5cd92ff,
        data2: 0x29be,
        data3: 0x454c,
        data4: [0x8d, 0x04, 0xd8, 0x28, 0x79, 0xfb, 0x3f, 0x1b],
    };

    #[repr(C)]
    struct IVirtualDesktopManagerVtbl {
        // IUnknown
        query_interface: unsafe extern "system" fn(*mut c_void, *const Guid, *mut *mut c_void) -> i32,
        add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
        release: unsafe extern "system" fn(*mut c_void) -> u32,
        // IVirtualDesktopManager
        is_window_on_current_virtual_desktop:
            unsafe extern "system" fn(*mut c_void, HWND, *mut BOOL) -> i32,
        get_window_desktop_id: unsafe extern "system" fn(*mut c_void, HWND, *mut Guid) -> i32,
        move_window_to_desktop: unsafe extern "system" fn(*mut c_void, HWND, *const Guid) -> i32,
    }

    #[repr(C)]
    struct IVirtualDesktopManagerRaw {
        vtbl: *const IVirtualDesktopManagerVtbl,
    }

    struct EnumState {
        target_pid: u32,
        hwnds: Vec<HWND>,
    }

    unsafe extern "system" fn enum_windows_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let state = &mut *(lparam as *mut EnumState);
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == state.target_pid && IsWindowVisible(hwnd) != 0 {
            state.hwnds.push(hwnd);
        }
        TRUE
    }

    fn read_virtual_desktop_ids_from_registry() -> Vec<Guid> {
        let subkey: Vec<u16> =
            OsStr::new(r"Software\Microsoft\Windows\CurrentVersion\Explorer\VirtualDesktops")
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
        let value_name: Vec<u16> = OsStr::new("VirtualDesktopIDs")
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();

        let mut hkey: HKEY = std::ptr::null_mut();
        let open_rc = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                subkey.as_ptr(),
                0,
                KEY_READ,
                &mut hkey,
            )
        };
        if open_rc != 0 {
            return Vec::new();
        }

        let mut data_type: u32 = 0;
        let mut data_len: u32 = 0;
        let q1 = unsafe {
            RegQueryValueExW(
                hkey,
                value_name.as_ptr(),
                std::ptr::null(),
                &mut data_type,
                std::ptr::null_mut(),
                &mut data_len,
            )
        };
        if q1 != 0 || data_len == 0 {
            unsafe { RegCloseKey(hkey) };
            return Vec::new();
        }

        let mut buf = vec![0u8; data_len as usize];
        let q2 = unsafe {
            RegQueryValueExW(
                hkey,
                value_name.as_ptr(),
                std::ptr::null(),
                &mut data_type,
                buf.as_mut_ptr(),
                &mut data_len,
            )
        };
        unsafe { RegCloseKey(hkey) };
        if q2 != 0 {
            return Vec::new();
        }
        buf.truncate(data_len as usize);
        VirtualDesktopManager::parse_virtual_desktop_guids(&buf)
    }

    pub fn isolate_process_windows_win32(
        pid: u32,
        width: i32,
        height: i32,
        virtual_desktop_index: usize,
    ) -> IsolationResult {
        let mut state = EnumState {
            target_pid: pid,
            hwnds: Vec::new(),
        };
        unsafe {
            EnumWindows(Some(enum_windows_cb), &mut state as *mut EnumState as LPARAM);
        }

        let mut adjusted = 0usize;
        for &hwnd in &state.hwnds {
            unsafe {
                if IsIconic(hwnd) != 0 {
                    // Never stay minimized (prevents Chromium occlusion throttling)
                    ShowWindow(hwnd, SW_RESTORE);
                }
                if SetWindowPos(
                    hwnd,
                    std::ptr::null_mut(),
                    0,
                    0,
                    width.max(800),
                    height.max(600),
                    SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE,
                ) != 0
                {
                    adjusted += 1;
                }
            }
        }

        let desktops = read_virtual_desktop_ids_from_registry();
        let Some(&target_guid) = desktops.get(virtual_desktop_index) else {
            let msg = format!(
                "Target virtual_desktop_index={virtual_desktop_index} unavailable (detected {} desktop(s)); keeping 1280x720 window unminimized",
                desktops.len()
            );
            tracing::warn!("{msg}");
            return IsolationResult {
                windows_adjusted: adjusted,
                windows_moved: 0,
                fallback_warning: Some(msg),
            };
        };

        let mut moved = 0usize;
        let mut warning = None;
        unsafe {
            let hr_init = CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32);
            let mut mgr_ptr: *mut c_void = std::ptr::null_mut();
            let hr_create = CoCreateInstance(
                &CLSID_VIRTUAL_DESKTOP_MANAGER as *const Guid as *const _,
                std::ptr::null_mut(),
                CLSCTX_ALL,
                &IID_IVIRTUAL_DESKTOP_MANAGER as *const Guid as *const _,
                &mut mgr_ptr,
            );
            if hr_create >= 0 && !mgr_ptr.is_null() {
                let mgr = &*(mgr_ptr as *const IVirtualDesktopManagerRaw);
                let vtbl = &*mgr.vtbl;
                for &hwnd in &state.hwnds {
                    let hr_move = (vtbl.move_window_to_desktop)(mgr_ptr, hwnd, &target_guid);
                    if hr_move >= 0 {
                        moved += 1;
                    }
                }
                (vtbl.release)(mgr_ptr);
            } else {
                warning = Some(format!("CoCreateInstance(IVirtualDesktopManager) failed: 0x{hr_create:08x}"));
            }
            if hr_init >= 0 {
                CoUninitialize();
            }
        }

        IsolationResult {
            windows_adjusted: adjusted,
            windows_moved: moved,
            fallback_warning: warning,
        }
    }
}
