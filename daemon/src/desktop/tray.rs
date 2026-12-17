use crate::broker::models::SlotRuntime;
use crate::broker::{Broker, BrokerError, BrokerEvent};
use crate::config::{ArchitectMode, ConfigError, ConfigManager, StorageMode};
use std::sync::Arc;

#[derive(Debug, Clone)]
pub struct OperatorSnapshot {
    pub master_switch: bool,
    pub architect_mode: ArchitectMode,
    pub storage_mode: StorageMode,
    pub slots: Vec<SlotRuntime>,
}

/// Platform-agnostic Operator Plane controller wired into System Tray and tests.
pub struct OperatorController {
    broker: Arc<Broker>,
    config: Arc<ConfigManager>,
}

impl OperatorController {
    pub fn new(broker: Arc<Broker>, config: Arc<ConfigManager>) -> Arc<Self> {
        Arc::new(Self { broker, config })
    }

    pub async fn set_master_switch(&self, enabled: bool) -> Result<bool, ConfigError> {
        self.config.update_system(|sys| {
            sys.master_switch = enabled;
        })?;
        if enabled {
            self.broker.schedule_ready_jobs().await;
        }
        Ok(enabled)
    }

    pub async fn toggle_master_switch(&self) -> Result<bool, ConfigError> {
        let next = !self.config.get().system.master_switch;
        self.set_master_switch(next).await
    }

    pub fn toggle_architect_mode(&self) -> Result<ArchitectMode, ConfigError> {
        let next = match self.config.get().system.architect_mode {
            ArchitectMode::IdeLed => ArchitectMode::WebLed,
            ArchitectMode::WebLed => ArchitectMode::IdeLed,
        };
        self.config.update_system(|sys| {
            sys.architect_mode = next;
        })?;
        Ok(next)
    }

    pub fn toggle_storage_mode(&self) -> Result<StorageMode, ConfigError> {
        let next = match self.config.get().system.storage_mode {
            StorageMode::LocalDirect => StorageMode::DriveSyncBridge,
            StorageMode::DriveSyncBridge => StorageMode::LocalDirect,
        };
        self.config.update_system(|sys| {
            sys.storage_mode = next;
        })?;
        Ok(next)
    }

    pub fn set_storage_mode(&self, mode: StorageMode) -> Result<(), ConfigError> {
        self.config.update_system(|sys| {
            sys.storage_mode = mode;
        })?;
        Ok(())
    }

    pub async fn release_quarantine(&self, slot_id: &str) -> Result<(), BrokerError> {
        self.broker.release_quarantine(slot_id).await
    }

    pub async fn status_snapshot(&self) -> OperatorSnapshot {
        let sys = self.config.get().system;
        let slots = self.broker.list_slots().await;
        OperatorSnapshot {
            master_switch: sys.master_switch,
            architect_mode: sys.architect_mode,
            storage_mode: sys.storage_mode,
            slots,
        }
    }

    pub fn broker(&self) -> &Arc<Broker> {
        &self.broker
    }
}

pub fn open_url_in_default_browser(url: &str) {
    #[cfg(windows)]
    {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        let op: Vec<u16> = OsStr::new("open").encode_wide().chain(std::iter::once(0)).collect();
        let wurl: Vec<u16> = OsStr::new(url).encode_wide().chain(std::iter::once(0)).collect();
        unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                op.as_ptr(),
                wurl.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            );
        }
    }
    #[cfg(not(windows))]
    {
        let _ = url;
    }
}

pub struct SingleInstanceGuard {
    #[cfg(windows)]
    handle: isize,
}

impl SingleInstanceGuard {
    pub fn acquire(mutex_name: &str) -> Result<Option<Self>, std::io::Error> {
        #[cfg(windows)]
        {
            use std::ffi::OsStr;
            use std::os::windows::ffi::OsStrExt;
            use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS};
            use windows_sys::Win32::System::Threading::CreateMutexW;

            let wide: Vec<u16> = OsStr::new(mutex_name)
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            let handle = unsafe { CreateMutexW(std::ptr::null(), 0, wide.as_ptr()) };
            if handle.is_null() {
                return Err(std::io::Error::last_os_error());
            }
            let err = unsafe { GetLastError() };
            if err == ERROR_ALREADY_EXISTS {
                unsafe {
                    CloseHandle(handle);
                }
                return Ok(None);
            }
            Ok(Some(Self {
                handle: handle as isize,
            }))
        }
        #[cfg(not(windows))]
        {
            let _ = mutex_name;
            Ok(Some(Self {}))
        }
    }
}

#[cfg(windows)]
impl Drop for SingleInstanceGuard {
    fn drop(&mut self) {
        if self.handle != 0 {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(self.handle as _);
            }
        }
    }
}

pub struct SystemTrayHandle {
    #[cfg(windows)]
    hwnd_raw: usize,
    #[cfg(windows)]
    thread: Option<std::thread::JoinHandle<()>>,
    #[cfg(windows)]
    alert_task: Option<tokio::task::JoinHandle<()>>,
}

impl SystemTrayHandle {
    pub fn start(
        controller: Arc<OperatorController>,
        shutdown_tx: tokio::sync::watch::Sender<bool>,
    ) -> Result<Self, std::io::Error> {
        Self::start_with_native_ui(controller, shutdown_tx, None)
    }

    pub fn start_with_native_ui(
        controller: Arc<OperatorController>,
        shutdown_tx: tokio::sync::watch::Sender<bool>,
        show_ui_cb: Option<Arc<dyn Fn() + Send + Sync>>,
    ) -> Result<Self, std::io::Error> {
        #[cfg(windows)]
        {
            win32_tray::start_tray(controller, shutdown_tx, show_ui_cb)
        }
        #[cfg(not(windows))]
        {
            let _ = (controller, shutdown_tx, show_ui_cb);
            Ok(Self {})
        }
    }

    pub fn start_with_dashboard(
        controller: Arc<OperatorController>,
        shutdown_tx: tokio::sync::watch::Sender<bool>,
        _dashboard_url: Option<String>,
    ) -> Result<Self, std::io::Error> {
        Self::start_with_native_ui(controller, shutdown_tx, None)
    }

    pub fn shutdown(mut self) {
        #[cfg(windows)]
        {
            if let Some(t) = self.alert_task.take() {
                t.abort();
            }
            win32_tray::close_tray_hwnd(self.hwnd_raw);
            if let Some(handle) = self.thread.take() {
                let _ = handle.join();
            }
        }
    }
}

pub fn show_native_window_by_title(title: &str) -> bool {
    #[cfg(windows)]
    {
        win32_tray::show_window_by_title(title)
    }
    #[cfg(not(windows))]
    {
        let _ = title;
        false
    }
}

pub fn signal_existing_instance_show_window() -> bool {
    #[cfg(windows)]
    {
        let showed = win32_tray::show_window_by_title(crate::APP_WINDOW_TITLE)
            || win32_tray::show_window_by_title("OrbitAgents");
        let signaled = win32_tray::signal_show_window();
        showed || signaled
    }
    #[cfg(not(windows))]
    {
        false
    }
}

#[cfg(windows)]
mod win32_tray {
    use super::*;
    use crate::broker::models::SlotState;
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::sync::mpsc;
    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM};
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::Shell::{
        Shell_NotifyIconW, NIF_ICON, NIF_INFO, NIF_MESSAGE, NIF_TIP, NIM_ADD, NIM_DELETE,
        NIM_MODIFY, NOTIFYICONDATAW,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        AppendMenuW, CreatePopupMenu, CreateWindowExW, DefWindowProcW, DestroyMenu,
        DestroyWindow, DispatchMessageW, FindWindowW, GetCursorPos, GetMessageW,
        GetWindowLongPtrW, LoadIconW, LoadImageW, PostMessageW, PostQuitMessage, RegisterClassW,
        SetForegroundWindow, SetWindowLongPtrW, ShowWindow, TrackPopupMenu, TranslateMessage,
        CW_USEDEFAULT, GWLP_USERDATA, HICON, IDI_APPLICATION, IMAGE_ICON, LR_DEFAULTCOLOR,
        MF_CHECKED, MF_GRAYED, MF_SEPARATOR, MF_STRING, MSG, SW_RESTORE, SW_SHOW,
        TPM_BOTTOMALIGN, TPM_LEFTALIGN, WM_CLOSE, WM_COMMAND, WM_DESTROY, WM_LBUTTONDBLCLK,
        WM_RBUTTONUP, WM_USER, WNDCLASSW, WS_OVERLAPPEDWINDOW,
    };

    unsafe fn load_orbit_icon(hinstance: *mut core::ffi::c_void, size: i32) -> HICON {
        let custom = LoadImageW(
            hinstance,
            1usize as *const u16,
            IMAGE_ICON,
            size,
            size,
            LR_DEFAULTCOLOR,
        ) as HICON;
        if !custom.is_null() {
            custom
        } else {
            LoadIconW(std::ptr::null_mut(), IDI_APPLICATION)
        }
    }

    const WM_TRAYICON: u32 = WM_USER + 1;
    const WM_TRAY_NOTIFY_BALLOON: u32 = WM_USER + 2;
    const WM_SHOW_NATIVE_GUI: u32 = WM_USER + 3;
    const CMD_OPEN_UI: usize = 1000;
    const CMD_MASTER_SWITCH: usize = 1001;
    const CMD_ARCHITECT_MODE: usize = 1002;
    const CMD_STORAGE_MODE: usize = 1003;
    const CMD_QUIT: usize = 1099;
    const CMD_RELEASE_BASE: usize = 2000;

    struct TrayState {
        controller: Arc<OperatorController>,
        runtime: tokio::runtime::Handle,
        shutdown_tx: tokio::sync::watch::Sender<bool>,
        show_ui_cb: Option<Arc<dyn Fn() + Send + Sync>>,
        quarantined_slots: Vec<String>,
        nid: NOTIFYICONDATAW,
    }

    pub fn show_window_by_title(title: &str) -> bool {
        let wide_title = to_wide(title);
        let hwnd = unsafe { FindWindowW(std::ptr::null(), wide_title.as_ptr()) };
        if !hwnd.is_null() {
            unsafe {
                ShowWindow(hwnd, SW_SHOW);
                ShowWindow(hwnd, SW_RESTORE);
                SetForegroundWindow(hwnd);
            }
            true
        } else {
            false
        }
    }

    pub fn signal_show_window() -> bool {
        let class_name = to_wide("BlindboxBrokerTrayClass");
        let hwnd = unsafe { FindWindowW(class_name.as_ptr(), std::ptr::null()) };
        if !hwnd.is_null() {
            unsafe {
                PostMessageW(hwnd, WM_SHOW_NATIVE_GUI, 0, 0);
            }
            true
        } else {
            false
        }
    }

    fn to_wide(s: &str) -> Vec<u16> {
        OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
    }

    fn copy_wide(dst: &mut [u16], text: &str) {
        dst.fill(0);
        for (i, ch) in text.encode_utf16().take(dst.len().saturating_sub(1)).enumerate() {
            dst[i] = ch;
        }
    }

    pub fn start_tray(
        controller: Arc<OperatorController>,
        shutdown_tx: tokio::sync::watch::Sender<bool>,
        show_ui_cb: Option<Arc<dyn Fn() + Send + Sync>>,
    ) -> Result<SystemTrayHandle, std::io::Error> {
        let rt_handle = tokio::runtime::Handle::current();
        let (tx, rx) = mpsc::channel::<Result<usize, std::io::Error>>();

        let ctrl_thread = Arc::clone(&controller);
        let thread = std::thread::Builder::new()
            .name("blindbox-tray".into())
            .spawn(move || {
                let class_name = to_wide("BlindboxBrokerTrayClass");
                let hinstance = unsafe { GetModuleHandleW(std::ptr::null()) };
                let wc = WNDCLASSW {
                    style: 0,
                    lpfnWndProc: Some(tray_wnd_proc),
                    cbClsExtra: 0,
                    cbWndExtra: 0,
                    hInstance: hinstance,
                    hIcon: unsafe { load_orbit_icon(hinstance, 32) },
                    hCursor: std::ptr::null_mut(),
                    hbrBackground: std::ptr::null_mut(),
                    lpszMenuName: std::ptr::null(),
                    lpszClassName: class_name.as_ptr(),
                };
                unsafe {
                    RegisterClassW(&wc);
                }

                let hwnd = unsafe {
                    CreateWindowExW(
                        0,
                        class_name.as_ptr(),
                        to_wide(crate::APP_WINDOW_TITLE).as_ptr(),
                        WS_OVERLAPPEDWINDOW,
                        CW_USEDEFAULT,
                        CW_USEDEFAULT,
                        0,
                        0,
                        std::ptr::null_mut(),
                        std::ptr::null_mut(),
                        hinstance,
                        std::ptr::null(),
                    )
                };
                if hwnd.is_null() {
                    let _ = tx.send(Err(std::io::Error::last_os_error()));
                    return;
                }

                let mut nid: NOTIFYICONDATAW = unsafe { std::mem::zeroed() };
                nid.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
                nid.hWnd = hwnd;
                nid.uID = 1;
                nid.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
                nid.uCallbackMessage = WM_TRAYICON;
                nid.hIcon = unsafe { load_orbit_icon(hinstance, 32) };
                copy_wide(&mut nid.szTip, crate::APP_WINDOW_TITLE);

                let state = Box::new(TrayState {
                    controller: ctrl_thread,
                    runtime: rt_handle,
                    shutdown_tx,
                    show_ui_cb,
                    quarantined_slots: Vec::new(),
                    nid,
                });
                let state_ptr = Box::into_raw(state);
                unsafe {
                    SetWindowLongPtrW(hwnd, GWLP_USERDATA, state_ptr as isize);
                    Shell_NotifyIconW(NIM_ADD, &(*state_ptr).nid);
                }

                let _ = tx.send(Ok(hwnd as usize));

                let mut msg: MSG = unsafe { std::mem::zeroed() };
                while unsafe { GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) } > 0 {
                    unsafe {
                        TranslateMessage(&msg);
                        DispatchMessageW(&msg);
                    }
                }

                unsafe {
                    let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut TrayState;
                    if !ptr.is_null() {
                        Shell_NotifyIconW(NIM_DELETE, &(*ptr).nid);
                        SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
                        drop(Box::from_raw(ptr));
                    }
                }
            })?;

        let hwnd_raw = rx
            .recv()
            .map_err(|_| std::io::Error::other("tray thread failed before initialization"))??;

        let mut events_rx = controller.broker().subscribe_events();
        let alert_task = tokio::spawn(async move {
            while let Ok(evt) = events_rx.recv().await {
                if matches!(evt, BrokerEvent::SlotQuarantined { .. }) {
                    unsafe {
                        PostMessageW(hwnd_raw as HWND, WM_TRAY_NOTIFY_BALLOON, 0, 0);
                    }
                }
            }
        });

        Ok(SystemTrayHandle {
            hwnd_raw,
            thread: Some(thread),
            alert_task: Some(alert_task),
        })
    }

    pub fn close_tray_hwnd(hwnd_raw: usize) {
        if hwnd_raw != 0 {
            unsafe {
                PostMessageW(hwnd_raw as HWND, WM_CLOSE, 0, 0);
            }
        }
    }

    unsafe extern "system" fn tray_wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        let state_ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut TrayState;

        match msg {
            WM_SHOW_NATIVE_GUI => {
                if !state_ptr.is_null() {
                    open_native_ui(&*state_ptr);
                }
                0
            }
            WM_TRAYICON => {
                let evt = lparam as u32;
                if evt == WM_RBUTTONUP && !state_ptr.is_null() {
                    show_context_menu(hwnd, &mut *state_ptr);
                } else if evt == WM_LBUTTONDBLCLK && !state_ptr.is_null() {
                    open_native_ui(&*state_ptr);
                }
                0
            }
            WM_TRAY_NOTIFY_BALLOON => {
                if !state_ptr.is_null() {
                    let st = &mut *state_ptr;
                    st.nid.uFlags = NIF_INFO;
                    copy_wide(&mut st.nid.szInfoTitle, "Blindbox Slot Quarantined");
                    copy_wide(
                        &mut st.nid.szInfo,
                        "A worker slot raised SLOT_ALERT (NEEDS_HUMAN/error) and was quarantined.",
                    );
                    Shell_NotifyIconW(NIM_MODIFY, &st.nid);
                }
                0
            }
            WM_COMMAND => {
                if !state_ptr.is_null() {
                    let st = &mut *state_ptr;
                    let cmd = wparam & 0xffff;
                    match cmd {
                        CMD_OPEN_UI => {
                            open_native_ui(st);
                        }
                        CMD_MASTER_SWITCH => {
                            let c = Arc::clone(&st.controller);
                            st.runtime.spawn(async move {
                                let _ = c.toggle_master_switch().await;
                            });
                        }
                        CMD_ARCHITECT_MODE => {
                            let _ = st.controller.toggle_architect_mode();
                        }
                        CMD_STORAGE_MODE => {
                            let _ = st.controller.toggle_storage_mode();
                        }
                        CMD_QUIT => {
                            let app_dir = crate::bootstrap::resolve_app_data_dir();
                            let _ = std::fs::write(app_dir.join("manual_quit.flag"), "tray_quit");
                            let _ = std::fs::remove_file(app_dir.join("restarting.flag"));
                            let broker = Arc::clone(st.controller.broker());
                            let shutdown_tx = st.shutdown_tx.clone();
                            st.runtime.spawn(async move {
                                let _ = tokio::time::timeout(
                                    std::time::Duration::from_millis(350),
                                    broker.close_all_worker_windows(),
                                )
                                .await;
                                let _ = shutdown_tx.send(true);
                            });
                            std::thread::spawn(|| {
                                std::thread::sleep(std::time::Duration::from_millis(1600));
                                std::process::exit(0);
                            });
                            PostMessageW(hwnd, WM_CLOSE, 0, 0);
                        }
                        id if id >= CMD_RELEASE_BASE => {
                            let idx = id - CMD_RELEASE_BASE;
                            if let Some(slot_id) = st.quarantined_slots.get(idx).cloned() {
                                let c = Arc::clone(&st.controller);
                                st.runtime.spawn(async move {
                                    let _ = c.release_quarantine(&slot_id).await;
                                });
                            }
                        }
                        _ => {}
                    }
                }
                0
            }
            WM_CLOSE => {
                DestroyWindow(hwnd);
                0
            }
            WM_DESTROY => {
                PostQuitMessage(0);
                0
            }
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    unsafe fn open_native_ui(st: &TrayState) {
        if let Some(cb) = &st.show_ui_cb {
            cb();
        }
    }

    unsafe fn show_context_menu(hwnd: HWND, st: &mut TrayState) {
        let snapshot = st.runtime.block_on(st.controller.status_snapshot());
        st.quarantined_slots.clear();

        let hmenu = CreatePopupMenu();
        if hmenu.is_null() {
            return;
        }

        if st.show_ui_cb.is_some() {
            AppendMenuW(
                hmenu,
                MF_STRING,
                CMD_OPEN_UI,
                to_wide(&format!("Open {}", crate::APP_WINDOW_TITLE)).as_ptr(),
            );
            AppendMenuW(hmenu, MF_SEPARATOR, 0, std::ptr::null());
        }

        let master_flag = if snapshot.master_switch {
            MF_STRING | MF_CHECKED
        } else {
            MF_STRING
        };
        let master_txt = to_wide(if snapshot.master_switch {
            "Master Switch: ON"
        } else {
            "Master Switch: OFF"
        });
        AppendMenuW(hmenu, master_flag, CMD_MASTER_SWITCH, master_txt.as_ptr());

        let arch_txt = to_wide(&format!("Architect Mode: {:?}", snapshot.architect_mode));
        AppendMenuW(hmenu, MF_STRING, CMD_ARCHITECT_MODE, arch_txt.as_ptr());

        let stor_txt = to_wide(&format!("Storage Mode: {:?}", snapshot.storage_mode));
        AppendMenuW(hmenu, MF_STRING, CMD_STORAGE_MODE, stor_txt.as_ptr());

        AppendMenuW(hmenu, MF_SEPARATOR, 0, std::ptr::null());

        for slot in &snapshot.slots {
            let line = to_wide(&format!("{} ({}) - {:?}", slot.slot_id, slot.role, slot.state));
            AppendMenuW(hmenu, MF_STRING | MF_GRAYED, 0, line.as_ptr());
            if slot.state == SlotState::Quarantined {
                let idx = st.quarantined_slots.len();
                st.quarantined_slots.push(slot.slot_id.clone());
                let rel_txt = to_wide(&format!("Release Quarantine: {}", slot.slot_id));
                AppendMenuW(hmenu, MF_STRING, CMD_RELEASE_BASE + idx, rel_txt.as_ptr());
            }
        }

        AppendMenuW(hmenu, MF_SEPARATOR, 0, std::ptr::null());
        AppendMenuW(hmenu, MF_STRING, CMD_QUIT, to_wide("Quit").as_ptr());

        let mut pt = POINT { x: 0, y: 0 };
        GetCursorPos(&mut pt);
        SetForegroundWindow(hwnd);
        TrackPopupMenu(
            hmenu,
            TPM_LEFTALIGN | TPM_BOTTOMALIGN,
            pt.x,
            pt.y,
            0,
            hwnd,
            std::ptr::null(),
        );
        DestroyMenu(hmenu);
    }
}
