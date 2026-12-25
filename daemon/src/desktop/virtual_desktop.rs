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
    pub mode_used: String,
    pub last_hresult: Option<String>,
    pub fallback_warning: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct WindowDesktopProbe {
    pub hwnd_hex: String,
    pub is_on_current_hr: String,
    pub on_current_desktop: Option<bool>,
    pub get_desktop_id_hr: String,
    pub current_desktop_guid: Option<String>,
    pub move_to_desktop_hr: String,
    pub target_desktop_guid: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct VirtualDesktopProbeReport {
    pub target_pid: u32,
    pub detected_desktops: Vec<String>,
    pub visible_windows_found: usize,
    pub co_init_hr: String,
    pub co_create_hr: String,
    pub windows: Vec<WindowDesktopProbe>,
    pub notes: Vec<String>,
}

pub struct VirtualDesktopManager;

impl VirtualDesktopManager {
    /// Strict window title matcher so hidden sweeps / window closing ONLY target
    /// dedicated background `[OrbitWorker]` Chrome windows — never personal user Chrome
    /// tabs (even if they open Gemini/Claude/DeepSeek) or Setup Chrome windows.
    pub fn is_orbit_worker_window_title(title_lower: &str) -> bool {
        if title_lower.is_empty()
            || title_lower.contains("sub-agents_bridge")
            || title_lower.contains("chrome setup guide")
            || title_lower.contains("microsoft edge")
            || title_lower.contains("microsoft\u{200b} edge")
        {
            return false;
        }
        let has_marker =
            title_lower.contains("[orbitworker]") || title_lower.starts_with("orbitworker");
        if !has_marker {
            return false;
        }
        // Reject the OrbitAgents Desktop GUI window itself, while allowing Chrome worker windows
        // even if Gemini auto-titled the conversation with "OrbitAgents"
        if title_lower.contains("orbitagents")
            && !title_lower.contains("google chrome")
            && !title_lower.contains("chromium")
        {
            return false;
        }
        true
    }

    pub fn format_guid(g: &Guid) -> String {
        format!(
            "{{{:08x}-{:04x}-{:04x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}}}",
            g.data1,
            g.data2,
            g.data3,
            g.data4[0],
            g.data4[1],
            g.data4[2],
            g.data4[3],
            g.data4[4],
            g.data4[5],
            g.data4[6],
            g.data4[7],
        )
    }

    pub fn probe_process_windows(
        pid: u32,
        virtual_desktop_index: usize,
    ) -> VirtualDesktopProbeReport {
        #[cfg(windows)]
        {
            win32::probe_process_windows_win32(pid, virtual_desktop_index)
        }
        #[cfg(not(windows))]
        {
            let _ = (pid, virtual_desktop_index);
            VirtualDesktopProbeReport {
                target_pid: pid,
                detected_desktops: Vec::new(),
                visible_windows_found: 0,
                co_init_hr: "N/A".into(),
                co_create_hr: "N/A".into(),
                windows: Vec::new(),
                notes: vec!["Only supported on Windows".into()],
            }
        }
    }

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
                mode_used: "unsupported".into(),
                last_hresult: None,
                fallback_warning: Some("Virtual Desktop isolation is only supported on Windows".into()),
            }
        }
    }

    /// Hides or reveals a worker Chrome window invisibly at full desktop size without minimizing
    /// (zero Chromium occlusion throttling, zero Taskbar button, click-through when hidden).
    pub fn set_worker_window_hidden(
        pid: u32,
        hidden: bool,
        width: i32,
        height: i32,
    ) -> IsolationResult {
        #[cfg(windows)]
        {
            win32::set_worker_window_hidden_win32(pid, hidden, width, height)
        }
        #[cfg(not(windows))]
        {
            let _ = (pid, hidden, width, height);
            IsolationResult {
                windows_adjusted: 0,
                windows_moved: 0,
                mode_used: "unsupported".into(),
                last_hresult: None,
                fallback_warning: None,
            }
        }
    }

    /// Applies hidden/visible state across all existing Gemini Chrome worker windows.
    /// Personal Chrome windows without `[OrbitWorker]` titles are never modified.
    pub fn set_all_gemini_windows_hidden(hidden: bool, width: i32, height: i32) -> usize {
        #[cfg(windows)]
        {
            win32::set_all_gemini_windows_hidden_win32(hidden, width, height)
        }
        #[cfg(not(windows))]
        {
            let _ = (hidden, width, height);
            0
        }
    }

    /// Enforces canonical desktop geometry (`>= 1280x800`, never minimized) across all visible
    /// `[OrbitWorker]` Chrome windows without changing Z-order, flashing, or stealing focus.
    /// Ensures the extension ALWAYS reads the clean desktop layout even when Hide Chrome is OFF.
    pub fn normalize_all_worker_window_geometry(width: i32, height: i32) -> usize {
        #[cfg(windows)]
        {
            win32::normalize_all_worker_window_geometry_win32(width, height)
        }
        #[cfg(not(windows))]
        {
            let _ = (width, height);
            0
        }
    }

    /// Cleanly posts WM_CLOSE to all Google Chrome Gemini worker windows (STRICTLY chrome.exe only;
    /// NEVER touches Microsoft Edge or non-Gemini personal Chrome windows).
    pub fn close_all_gemini_chrome_windows() -> usize {
        #[cfg(windows)]
        {
            win32::close_all_gemini_chrome_windows_win32()
        }
        #[cfg(not(windows))]
        {
            0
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
    use windows_sys::Win32::Foundation::{CloseHandle, BOOL, HWND, LPARAM, RECT, TRUE};
    use windows_sys::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_APARTMENTTHREADED,
    };
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetClassNameW, GetWindowLongW, GetWindowRect, GetWindowTextW,
        GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible, SetLayeredWindowAttributes,
        SetWindowLongW, SetWindowPos, ShowWindow, GWL_EXSTYLE, HWND_BOTTOM, HWND_TOP, LWA_ALPHA,
        SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW, SW_HIDE,
        SW_RESTORE, SW_SHOWNOACTIVATE, WS_EX_APPWINDOW, WS_EX_LAYERED, WS_EX_NOACTIVATE,
        WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT,
    };

    fn hidden_style_cache() -> &'static std::sync::Mutex<std::collections::HashMap<isize, bool>> {
        static CACHE: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<isize, bool>>> =
            std::sync::OnceLock::new();
        CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
    }

    const CLSID_TASKBAR_LIST: Guid = Guid {
        data1: 0x56fdf344,
        data2: 0xfd6d,
        data3: 0x11d0,
        data4: [0x95, 0x8a, 0x00, 0x60, 0x97, 0xc9, 0xa0, 0x90],
    };

    const IID_ITASKBAR_LIST: Guid = Guid {
        data1: 0x56fdf342,
        data2: 0xfd6d,
        data3: 0x11d0,
        data4: [0x95, 0x8a, 0x00, 0x60, 0x97, 0xc9, 0xa0, 0x90],
    };

    #[repr(C)]
    struct ITaskbarListVtbl {
        query_interface: unsafe extern "system" fn(*mut c_void, *const Guid, *mut *mut c_void) -> i32,
        add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
        release: unsafe extern "system" fn(*mut c_void) -> u32,
        hr_init: unsafe extern "system" fn(*mut c_void) -> i32,
        add_tab: unsafe extern "system" fn(*mut c_void, HWND) -> i32,
        delete_tab: unsafe extern "system" fn(*mut c_void, HWND) -> i32,
        activate_tab: unsafe extern "system" fn(*mut c_void, HWND) -> i32,
        set_active_alt: unsafe extern "system" fn(*mut c_void, HWND) -> i32,
    }

    #[repr(C)]
    struct ITaskbarListRaw {
        vtbl: *const ITaskbarListVtbl,
    }

    unsafe fn set_taskbar_button_visible(hwnd: HWND, visible: bool) {
        let hr_init = CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32);
        let mut ptr: *mut c_void = std::ptr::null_mut();
        let hr = CoCreateInstance(
            &CLSID_TASKBAR_LIST as *const Guid as *const _,
            std::ptr::null_mut(),
            CLSCTX_ALL,
            &IID_ITASKBAR_LIST as *const Guid as *const _,
            &mut ptr,
        );
        if hr >= 0 && !ptr.is_null() {
            let tbl = &*(ptr as *const ITaskbarListRaw);
            let vtbl = &*tbl.vtbl;
            if (vtbl.hr_init)(ptr) >= 0 {
                if visible {
                    let _ = (vtbl.add_tab)(ptr, hwnd);
                } else {
                    let _ = (vtbl.delete_tab)(ptr, hwnd);
                }
            }
            (vtbl.release)(ptr);
        }
        if hr_init >= 0 {
            CoUninitialize();
        }
    }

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

    unsafe extern "system" fn enum_worker_pid_windows_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let state = &mut *(lparam as *mut EnumState);
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == state.target_pid && IsWindowVisible(hwnd) != 0 && is_gemini_worker_window(hwnd) {
            state.hwnds.push(hwnd);
        }
        TRUE
    }

    fn window_title_lower(hwnd: HWND) -> String {
        let mut buf = [0u16; 256];
        let len = unsafe { GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32) };
        if len <= 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buf[..len as usize]).to_ascii_lowercase()
    }

    fn window_class_name(hwnd: HWND) -> String {
        let mut buf = [0u16; 128];
        let len = unsafe { GetClassNameW(hwnd, buf.as_mut_ptr(), buf.len() as i32) };
        if len <= 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buf[..len as usize])
    }

    fn is_chrome_exe_window(hwnd: HWND) -> bool {
        let mut pid: u32 = 0;
        unsafe {
            GetWindowThreadProcessId(hwnd, &mut pid);
        }
        if pid == 0 {
            return false;
        }
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if handle.is_null() {
            return false;
        }
        let mut buf = [0u16; 512];
        let mut len: u32 = buf.len() as u32;
        let ok = unsafe { QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len) };
        unsafe {
            CloseHandle(handle);
        }
        if ok == 0 || len == 0 {
            return false;
        }
        let path_lower = String::from_utf16_lossy(&buf[..len as usize]).to_ascii_lowercase();
        path_lower.ends_with("\\chrome.exe") || path_lower == "chrome.exe"
    }

    fn is_gemini_worker_window(hwnd: HWND) -> bool {
        let title = window_title_lower(hwnd);
        if !super::VirtualDesktopManager::is_orbit_worker_window_title(&title) {
            return false;
        }
        let is_chrome_class = window_class_name(hwnd).eq_ignore_ascii_case("Chrome_WidgetWin_1");
        is_chrome_class && is_chrome_exe_window(hwnd)
    }

    unsafe extern "system" fn enum_gemini_windows_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let hwnds = &mut *(lparam as *mut Vec<HWND>);
        if IsWindowVisible(hwnd) != 0 && is_gemini_worker_window(hwnd) {
            hwnds.push(hwnd);
        }
        TRUE
    }

    unsafe fn apply_hidden_style(hwnd: HWND, hidden: bool, width: i32, height: i32) -> bool {
        // Always enforce canonical desktop viewport (>= 1280x800) so Gemini/Claude/DeepSeek
        // never collapse into narrow/mobile responsive layouts even when hidden or in Zero-DOM!
        let w = width.max(1280);
        let h = height.max(800);
        let mut rect = RECT {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };
        let needs_canonical_resize = if GetWindowRect(hwnd, &mut rect) != 0 {
            (rect.right - rect.left) < 1200 || (rect.bottom - rect.top) < 720
        } else {
            false
        };
        let cur_ex = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        if hidden {
            let already_hidden = (cur_ex & WS_EX_TOOLWINDOW) != 0
                && (cur_ex & WS_EX_LAYERED) != 0
                && (cur_ex & WS_EX_TRANSPARENT) != 0
                && (cur_ex & WS_EX_APPWINDOW) == 0;
            if already_hidden && IsIconic(hwnd) == 0 {
                // If a hidden worker window somehow shrank below desktop width, restore 1280x800
                // immediately without activating or flashing it.
                if needs_canonical_resize {
                    SetWindowPos(
                        hwnd,
                        HWND_BOTTOM,
                        0,
                        0,
                        w,
                        h,
                        SWP_NOMOVE | SWP_NOACTIVATE,
                    );
                }
                // Skip DWM SetLayeredWindowAttributes, SetWindowPos Z-order, & COM ITaskbarList::DeleteTab
                // when this HWND was already hidden (prevents periodic 1s screen FPS drops / stutter!).
                let key = hwnd as isize;
                let mut guard = hidden_style_cache().lock().unwrap_or_else(|e| e.into_inner());
                if guard.get(&key).copied() == Some(true) {
                    return true;
                }
                SetLayeredWindowAttributes(hwnd, 0, 0, LWA_ALPHA);
                SetWindowPos(
                    hwnd,
                    HWND_BOTTOM,
                    0,
                    0,
                    w,
                    h,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
                );
                set_taskbar_button_visible(hwnd, false);
                if guard.len() > 64 {
                    guard.retain(|&h, _| IsWindow(h as HWND) != 0);
                }
                guard.insert(key, true);
                return true;
            }
            if IsIconic(hwnd) != 0 {
                ShowWindow(hwnd, SW_RESTORE);
            }
            // Hide first so Windows Shell (explorer.exe) removes the Taskbar button before applying WS_EX_TOOLWINDOW
            ShowWindow(hwnd, SW_HIDE);
            let next_ex = (cur_ex
                | WS_EX_TOOLWINDOW
                | WS_EX_LAYERED
                | WS_EX_TRANSPARENT
                | WS_EX_NOACTIVATE)
                & !WS_EX_APPWINDOW;
            SetWindowLongW(hwnd, GWL_EXSTYLE, next_ex as i32);
            SetLayeredWindowAttributes(hwnd, 0, 0, LWA_ALPHA);
            ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            let ok = SetWindowPos(
                hwnd,
                HWND_BOTTOM,
                0,
                0,
                w,
                h,
                SWP_NOMOVE | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            ) != 0;
            set_taskbar_button_visible(hwnd, false);
            if let Ok(mut guard) = hidden_style_cache().lock() {
                guard.insert(hwnd as isize, true);
            }
            ok
        } else {
            if let Ok(mut guard) = hidden_style_cache().lock() {
                guard.insert(hwnd as isize, false);
            }
            let was_tool = (cur_ex & WS_EX_TOOLWINDOW) != 0;
            if was_tool {
                ShowWindow(hwnd, SW_HIDE);
            }
            let next_ex = (cur_ex
                & !(WS_EX_TOOLWINDOW | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE))
                | WS_EX_APPWINDOW;
            SetWindowLongW(hwnd, GWL_EXSTYLE, next_ex as i32);
            SetLayeredWindowAttributes(hwnd, 0, 255, LWA_ALPHA);
            ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            let ok = SetWindowPos(
                hwnd,
                HWND_TOP,
                80,
                60,
                w,
                h,
                SWP_NOACTIVATE | SWP_FRAMECHANGED | SWP_SHOWWINDOW,
            ) != 0;
            set_taskbar_button_visible(hwnd, true);
            ok
        }
    }

    pub fn set_worker_window_hidden_win32(
        pid: u32,
        hidden: bool,
        width: i32,
        height: i32,
    ) -> IsolationResult {
        let mut state = EnumState {
            target_pid: pid,
            hwnds: Vec::new(),
        };
        unsafe {
            EnumWindows(
                Some(enum_worker_pid_windows_cb),
                &mut state as *mut EnumState as LPARAM,
            );
        }
        let mut adjusted = 0usize;
        for &hwnd in &state.hwnds {
            if unsafe { apply_hidden_style(hwnd, hidden, width, height) } {
                adjusted += 1;
            }
        }
        IsolationResult {
            windows_adjusted: adjusted,
            windows_moved: 0,
            mode_used: if hidden {
                "hidden_transparent".into()
            } else {
                "visible_restored".into()
            },
            last_hresult: None,
            fallback_warning: None,
        }
    }

    pub fn set_all_gemini_windows_hidden_win32(
        hidden: bool,
        width: i32,
        height: i32,
    ) -> usize {
        let mut hwnds: Vec<HWND> = Vec::new();
        unsafe {
            EnumWindows(
                Some(enum_gemini_windows_cb),
                &mut hwnds as *mut Vec<HWND> as LPARAM,
            );
        }
        let mut adjusted = 0usize;
        for hwnd in hwnds {
            if unsafe { apply_hidden_style(hwnd, hidden, width, height) } {
                adjusted += 1;
            }
        }
        adjusted
    }

    pub fn normalize_all_worker_window_geometry_win32(width: i32, height: i32) -> usize {
        use windows_sys::Win32::UI::WindowsAndMessaging::SWP_NOZORDER;
        let w = width.max(1280);
        let h = height.max(800);
        let mut hwnds: Vec<HWND> = Vec::new();
        unsafe {
            EnumWindows(
                Some(enum_gemini_windows_cb),
                &mut hwnds as *mut Vec<HWND> as LPARAM,
            );
        }
        let mut adjusted = 0usize;
        for hwnd in hwnds {
            unsafe {
                let mut rect = RECT {
                    left: 0,
                    top: 0,
                    right: 0,
                    bottom: 0,
                };
                let is_min = IsIconic(hwnd) != 0;
                let needs_resize = if GetWindowRect(hwnd, &mut rect) != 0 {
                    (rect.right - rect.left) < 1200 || (rect.bottom - rect.top) < 720
                } else {
                    false
                };
                if is_min {
                    ShowWindow(hwnd, SW_RESTORE);
                }
                if is_min || needs_resize {
                    if SetWindowPos(
                        hwnd,
                        std::ptr::null_mut(),
                        0,
                        0,
                        w,
                        h,
                        SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE,
                    ) != 0
                    {
                        adjusted += 1;
                    }
                }
            }
        }
        adjusted
    }

    pub fn close_all_gemini_chrome_windows_win32() -> usize {
        use windows_sys::Win32::UI::WindowsAndMessaging::{PostMessageW, WM_CLOSE};
        let mut hwnds: Vec<HWND> = Vec::new();
        unsafe {
            EnumWindows(
                Some(enum_gemini_windows_cb),
                &mut hwnds as *mut Vec<HWND> as LPARAM,
            );
        }
        let count = hwnds.len();
        for hwnd in hwnds {
            unsafe {
                PostMessageW(hwnd, WM_CLOSE, 0, 0);
            }
        }
        count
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
            EnumWindows(
                Some(enum_worker_pid_windows_cb),
                &mut state as *mut EnumState as LPARAM,
            );
        }

        let mut adjusted = 0usize;
        let apply_background_fallback = |hwnd: HWND| -> bool {
            unsafe {
                if IsIconic(hwnd) != 0 {
                    // Never stay minimized (prevents Chromium occlusion throttling)
                    ShowWindow(hwnd, SW_RESTORE);
                } else {
                    ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                }
                SetWindowPos(
                    hwnd,
                    HWND_BOTTOM,
                    0,
                    0,
                    width.max(1280),
                    height.max(800),
                    SWP_NOMOVE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
                ) != 0
            }
        };

        for &hwnd in &state.hwnds {
            if apply_background_fallback(hwnd) {
                adjusted += 1;
            }
        }

        let desktops = read_virtual_desktop_ids_from_registry();
        let Some(&target_guid) = desktops.get(virtual_desktop_index) else {
            let msg = format!(
                "Target virtual_desktop_index={virtual_desktop_index} unavailable (detected {} desktop(s)); applied background_noactivate_fallback at {}x{}",
                desktops.len(),
                width.max(800),
                height.max(600)
            );
            tracing::warn!("{msg}");
            return IsolationResult {
                windows_adjusted: adjusted,
                windows_moved: 0,
                mode_used: "background_noactivate_fallback".into(),
                last_hresult: None,
                fallback_warning: Some(msg),
            };
        };

        let mut moved = 0usize;
        let mut last_hr: Option<String> = None;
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
                    last_hr = Some(format!("0x{:08x}", hr_move as u32));
                    if hr_move >= 0 {
                        moved += 1;
                    } else {
                        tracing::warn!(
                            hwnd = format!("0x{:x}", hwnd as usize),
                            hresult = format!("0x{:08x}", hr_move as u32),
                            "IVirtualDesktopManager::MoveWindowToDesktop rejected cross-process move; keeping background_noactivate_fallback"
                        );
                        apply_background_fallback(hwnd);
                    }
                }
                (vtbl.release)(mgr_ptr);
            } else {
                let hr_hex = format!("0x{:08x}", hr_create as u32);
                last_hr = Some(hr_hex.clone());
                warning = Some(format!("CoCreateInstance(IVirtualDesktopManager) failed: {hr_hex}"));
            }
            if hr_init >= 0 {
                CoUninitialize();
            }
        }

        let mode_used = if moved > 0 && moved == state.hwnds.len() {
            "virtual_desktop".to_string()
        } else {
            if warning.is_none() && !state.hwnds.is_empty() && moved == 0 {
                warning = Some(format!(
                    "MoveWindowToDesktop returned {} (cross-process E_ACCESSDENIED); using HWND_BOTTOM + SW_SHOWNOACTIVATE fallback",
                    last_hr.as_deref().unwrap_or("unknown")
                ));
            }
            "background_noactivate_fallback".to_string()
        };

        IsolationResult {
            windows_adjusted: adjusted,
            windows_moved: moved,
            mode_used,
            last_hresult: last_hr,
            fallback_warning: warning,
        }
    }

    pub fn probe_process_windows_win32(
        pid: u32,
        virtual_desktop_index: usize,
    ) -> VirtualDesktopProbeReport {
        let mut state = EnumState {
            target_pid: pid,
            hwnds: Vec::new(),
        };
        unsafe {
            EnumWindows(Some(enum_windows_cb), &mut state as *mut EnumState as LPARAM);
        }

        let desktops = read_virtual_desktop_ids_from_registry();
        let detected_desktops: Vec<String> =
            desktops.iter().map(VirtualDesktopManager::format_guid).collect();
        let mut notes = Vec::new();
        if desktops.len() < 2 {
            notes.push(format!(
                "Host currently has {} virtual desktop(s); probing MoveWindowToDesktop against desktop[0] to verify cross-process COM HRESULT",
                desktops.len()
            ));
        }
        let target_guid_opt = desktops
            .get(virtual_desktop_index)
            .or_else(|| desktops.first())
            .copied();

        let mut windows = Vec::new();
        let co_init_hr_val: i32;
        let co_create_hr_val: i32;

        unsafe {
            co_init_hr_val = CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32);
            let mut mgr_ptr: *mut c_void = std::ptr::null_mut();
            co_create_hr_val = CoCreateInstance(
                &CLSID_VIRTUAL_DESKTOP_MANAGER as *const Guid as *const _,
                std::ptr::null_mut(),
                CLSCTX_ALL,
                &IID_IVIRTUAL_DESKTOP_MANAGER as *const Guid as *const _,
                &mut mgr_ptr,
            );

            if co_create_hr_val >= 0 && !mgr_ptr.is_null() {
                let mgr = &*(mgr_ptr as *const IVirtualDesktopManagerRaw);
                let vtbl = &*mgr.vtbl;
                for &hwnd in &state.hwnds {
                    let mut on_cur: BOOL = 0;
                    let hr_cur =
                        (vtbl.is_window_on_current_virtual_desktop)(mgr_ptr, hwnd, &mut on_cur);

                    let mut cur_guid = Guid {
                        data1: 0,
                        data2: 0,
                        data3: 0,
                        data4: [0; 8],
                    };
                    let hr_get = (vtbl.get_window_desktop_id)(mgr_ptr, hwnd, &mut cur_guid);

                    let move_target = target_guid_opt.unwrap_or(cur_guid);
                    let hr_move = (vtbl.move_window_to_desktop)(mgr_ptr, hwnd, &move_target);

                    windows.push(WindowDesktopProbe {
                        hwnd_hex: format!("0x{:x}", hwnd as usize),
                        is_on_current_hr: format!("0x{:08x}", hr_cur as u32),
                        on_current_desktop: if hr_cur >= 0 { Some(on_cur != 0) } else { None },
                        get_desktop_id_hr: format!("0x{:08x}", hr_get as u32),
                        current_desktop_guid: if hr_get >= 0 {
                            Some(VirtualDesktopManager::format_guid(&cur_guid))
                        } else {
                            None
                        },
                        move_to_desktop_hr: format!("0x{:08x}", hr_move as u32),
                        target_desktop_guid: Some(VirtualDesktopManager::format_guid(&move_target)),
                    });
                }
                (vtbl.release)(mgr_ptr);
            } else {
                notes.push(format!(
                    "CoCreateInstance failed with HRESULT 0x{:08x}",
                    co_create_hr_val as u32
                ));
            }
            if co_init_hr_val >= 0 {
                CoUninitialize();
            }
        }

        VirtualDesktopProbeReport {
            target_pid: pid,
            detected_desktops,
            visible_windows_found: state.hwnds.len(),
            co_init_hr: format!("0x{:08x}", co_init_hr_val as u32),
            co_create_hr: format!("0x{:08x}", co_create_hr_val as u32),
            windows,
            notes,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::VirtualDesktopManager;

    #[test]
    fn orbit_worker_title_matcher_ignores_personal_and_setup_chrome() {
        assert!(VirtualDesktopManager::is_orbit_worker_window_title("[orbitworker] google gemini - google chrome"));
        assert!(VirtualDesktopManager::is_orbit_worker_window_title("[orbitworker] new session - claude"));
        assert!(!VirtualDesktopManager::is_orbit_worker_window_title("google gemini - google chrome"));
        assert!(!VirtualDesktopManager::is_orbit_worker_window_title("about:blank - google chrome"));
        assert!(!VirtualDesktopManager::is_orbit_worker_window_title("orbitagents - chrome setup guide"));
        assert!(!VirtualDesktopManager::is_orbit_worker_window_title("[orbitworker] orbitagents"));
    }
}
