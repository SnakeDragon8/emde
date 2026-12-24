use super::WindowsIntegrationStatus;
use std::ffi::c_void;
use std::fs;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};

const HKEY_CURRENT_USER: isize = 0x80000001u32 as isize;
const KEY_READ: u32 = 0x20019;
const KEY_WRITE: u32 = 0x20006;
const KEY_ALL_ACCESS: u32 = 0xF003F;
const REG_SZ: u32 = 1;
const REG_EXPAND_SZ: u32 = 2;
const ERROR_SUCCESS: i32 = 0;

const SHCNE_ASSOCCHANGED: i32 = 0x08000000;
const SHCNF_IDLIST: u32 = 0x0000;
const HWND_BROADCAST: *mut c_void = 0xFFFFusize as *mut c_void;
const WM_SETTINGCHANGE: u32 = 0x001A;
const SMTO_ABORTIFHUNG: u32 = 0x0002;

const MD_DOC_ICO_BYTES: &[u8] = include_bytes!("../../../icons/md-doc.ico");

const MD_EXTENSIONS: &[&str] = &[".md", ".markdown", ".mdown", ".mkd"];
const SUPPORTED_EXTENSIONS: &[&str] = &[
    ".md", ".markdown", ".mdown", ".mkd", ".c", ".h", ".cpp", ".hpp", ".cc", ".hh", ".s",
    ".asm", ".ld", ".sct", ".txt",
];

#[link(name = "advapi32")]
extern "system" {
    fn RegCreateKeyExW(
        hkey: isize,
        sub_key: *const u16,
        reserved: u32,
        class: *const u16,
        options: u32,
        sam_desired: u32,
        security_attributes: *const c_void,
        phk_result: *mut isize,
        lpdw_disposition: *mut u32,
    ) -> i32;
    fn RegOpenKeyExW(
        hkey: isize,
        sub_key: *const u16,
        options: u32,
        sam_desired: u32,
        phk_result: *mut isize,
    ) -> i32;
    fn RegSetValueExW(
        hkey: isize,
        value_name: *const u16,
        reserved: u32,
        dw_type: u32,
        data: *const u8,
        cb_data: u32,
    ) -> i32;
    fn RegQueryValueExW(
        hkey: isize,
        value_name: *const u16,
        reserved: *mut u32,
        lp_type: *mut u32,
        lp_data: *mut u8,
        lpcb_data: *mut u32,
    ) -> i32;
    fn RegDeleteValueW(hkey: isize, value_name: *const u16) -> i32;
    fn RegDeleteTreeW(hkey: isize, sub_key: *const u16) -> i32;
    fn RegCloseKey(hkey: isize) -> i32;
}

#[link(name = "shell32")]
extern "system" {
    fn SHChangeNotify(event_id: i32, flags: u32, item1: *const c_void, item2: *const c_void);
    fn ShellExecuteW(
        hwnd: *mut c_void,
        lp_operation: *const u16,
        lp_file: *const u16,
        lp_parameters: *const u16,
        lp_directory: *const u16,
        n_show_cmd: i32,
    ) -> isize;
}

#[link(name = "user32")]
extern "system" {
    fn SendMessageTimeoutW(
        hwnd: *mut c_void,
        msg: u32,
        wparam: usize,
        lparam: isize,
        fu_flags: u32,
        u_timeout: u32,
        lpdw_result: *mut usize,
    ) -> isize;
}

fn to_wide(s: &str) -> Vec<u16> {
    std::ffi::OsStr::new(s)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

fn set_reg_str(sub_key: &str, name: Option<&str>, value: &str, expand: bool) -> Result<(), String> {
    unsafe {
        let mut hkey: isize = 0;
        let key_w = to_wide(sub_key);
        let rc = RegCreateKeyExW(
            HKEY_CURRENT_USER,
            key_w.as_ptr(),
            0,
            std::ptr::null(),
            0,
            KEY_WRITE,
            std::ptr::null(),
            &mut hkey,
            std::ptr::null_mut(),
        );
        if rc != ERROR_SUCCESS {
            return Err(format!("写入注册表键失败 ({sub_key}): error {rc}"));
        }
        let val_w = to_wide(value);
        let name_w = name.map(to_wide);
        let name_ptr = name_w
            .as_ref()
            .map(|v| v.as_ptr())
            .unwrap_or(std::ptr::null());
        let set_rc = RegSetValueExW(
            hkey,
            name_ptr,
            0,
            if expand { REG_EXPAND_SZ } else { REG_SZ },
            val_w.as_ptr() as *const u8,
            (val_w.len() * 2) as u32,
        );
        RegCloseKey(hkey);
        if set_rc != ERROR_SUCCESS {
            return Err(format!("写入注册表值失败 ({sub_key}): error {set_rc}"));
        }
        Ok(())
    }
}

const ERROR_FILE_NOT_FOUND: i32 = 2;
const ERROR_PATH_NOT_FOUND: i32 = 3;

fn query_reg_str_checked(sub_key: &str, name: Option<&str>) -> Result<Option<String>, String> {
    unsafe {
        let mut hkey: isize = 0;
        let key_w = to_wide(sub_key);
        let open_rc = RegOpenKeyExW(HKEY_CURRENT_USER, key_w.as_ptr(), 0, KEY_READ, &mut hkey);
        if open_rc == ERROR_FILE_NOT_FOUND || open_rc == ERROR_PATH_NOT_FOUND {
            return Ok(None);
        }
        if open_rc != ERROR_SUCCESS {
            return Err(format!("读取注册表键失败 ({sub_key}): Win32 error {open_rc}"));
        }
        let name_w = name.map(to_wide);
        let name_ptr = name_w
            .as_ref()
            .map(|v| v.as_ptr())
            .unwrap_or(std::ptr::null());
        let mut reg_type: u32 = 0;
        let mut byte_len: u32 = 0;
        let probe = RegQueryValueExW(
            hkey,
            name_ptr,
            std::ptr::null_mut(),
            &mut reg_type,
            std::ptr::null_mut(),
            &mut byte_len,
        );
        if probe == ERROR_FILE_NOT_FOUND || probe == ERROR_PATH_NOT_FOUND {
            RegCloseKey(hkey);
            return Ok(None);
        }
        if probe != ERROR_SUCCESS {
            RegCloseKey(hkey);
            return Err(format!("查询注册表值长度失败 ({sub_key}): Win32 error {probe}"));
        }
        if reg_type != REG_SZ && reg_type != REG_EXPAND_SZ {
            RegCloseKey(hkey);
            return Err(format!(
                "注册表值类型异常 ({sub_key}): 期望 REG_SZ/REG_EXPAND_SZ，实际 type={reg_type}"
            ));
        }
        if byte_len == 0 {
            RegCloseKey(hkey);
            return Ok(Some(String::new()));
        }
        let mut buf = vec![0u8; byte_len as usize];
        let rc = RegQueryValueExW(
            hkey,
            name_ptr,
            std::ptr::null_mut(),
            &mut reg_type,
            buf.as_mut_ptr(),
            &mut byte_len,
        );
        RegCloseKey(hkey);
        if rc != ERROR_SUCCESS {
            return Err(format!("读取注册表值数据失败 ({sub_key}): Win32 error {rc}"));
        }
        let wide: Vec<u16> = buf
            .as_chunks::<2>().0.iter()
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        let trimmed_len = wide.iter().position(|&c| c == 0).unwrap_or(wide.len());
        Ok(Some(
            std::ffi::OsString::from_wide(&wide[..trimmed_len])
                .to_string_lossy()
                .to_string(),
        ))
    }
}

fn query_reg_str(sub_key: &str, name: Option<&str>) -> Option<String> {
    query_reg_str_checked(sub_key, name).ok().flatten()
}

fn delete_reg_tree(sub_key: &str) {
    unsafe {
        let key_w = to_wide(sub_key);
        let _ = RegDeleteTreeW(HKEY_CURRENT_USER, key_w.as_ptr());
    }
}

fn delete_reg_value(sub_key: &str, value_name: &str) {
    unsafe {
        let mut hkey: isize = 0;
        let key_w = to_wide(sub_key);
        if RegOpenKeyExW(HKEY_CURRENT_USER, key_w.as_ptr(), 0, KEY_ALL_ACCESS, &mut hkey)
            == ERROR_SUCCESS
        {
            let name_w = to_wide(value_name);
            let _ = RegDeleteValueW(hkey, name_w.as_ptr());
            RegCloseKey(hkey);
        }
    }
}

fn notify_assoc_changed() {
    unsafe {
        SHChangeNotify(
            SHCNE_ASSOCCHANGED,
            SHCNF_IDLIST,
            std::ptr::null(),
            std::ptr::null(),
        );
    }
}

fn notify_env_changed() {
    unsafe {
        let env_w = to_wide("Environment");
        let mut res: usize = 0;
        let _ = SendMessageTimeoutW(
            HWND_BROADCAST,
            WM_SETTINGCHANGE,
            0,
            env_w.as_ptr() as isize,
            SMTO_ABORTIFHUNG,
            1500,
            &mut res,
        );
    }
}

fn current_exe_str() -> Result<String, String> {
    let exe = std::env::current_exe().map_err(|e| format!("无法获取程序路径：{e}"))?;
    Ok(super::clean_path_buf(&exe)
        .to_string_lossy()
        .replace('/', "\\"))
}

fn local_emde_dir() -> Result<PathBuf, String> {
    let local_app = std::env::var("LOCALAPPDATA")
        .map_err(|_| "无法获取 LOCALAPPDATA 路径".to_string())?;
    Ok(PathBuf::from(local_app).join("EMDE"))
}

fn ensure_md_icon_file() -> Result<String, String> {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let bundled = dir.join("icons").join("md-doc.ico");
            if bundled.is_file() {
                return Ok(super::clean_path_buf(&bundled)
                    .to_string_lossy()
                    .replace('/', "\\"));
            }
        }
    }
    let dir = local_emde_dir()?;
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建图标目录：{e}"))?;
    let ico_path = dir.join("md-doc.ico");
    let need_write = fs::read(&ico_path)
        .map(|existing| existing != MD_DOC_ICO_BYTES)
        .unwrap_or(true);
    if need_write {
        fs::write(&ico_path, MD_DOC_ICO_BYTES)
            .map_err(|e| format!("写入文档图标失败：{e}"))?;
    }
    Ok(ico_path.to_string_lossy().replace('/', "\\"))
}

fn cli_bin_dir() -> Result<PathBuf, String> {
    Ok(local_emde_dir()?.join("bin"))
}

fn friendly_prog_id_label(prog_id: &str) -> String {
    let lower = prog_id.to_ascii_lowercase();
    if lower.is_empty() {
        return "未设置默认程序".to_string();
    }
    if lower.contains("emde") {
        return "EMDE".to_string();
    }
    if lower.contains("typora") {
        return "Typora".to_string();
    }
    if lower.contains("vscode")
        || lower.starts_with("code.")
        || lower == "code"
        || lower.contains("visualstudio")
    {
        return "VS Code".to_string();
    }
    if lower.contains("obsidian") {
        return "Obsidian".to_string();
    }
    if lower.contains("notepad++") {
        return "Notepad++".to_string();
    }
    if lower.contains("notepad") || lower.contains("txtfile") {
        return "记事本".to_string();
    }
    if lower.contains("cursor") {
        return "Cursor".to_string();
    }
    if lower.contains("marktext") {
        return "MarkText".to_string();
    }
    prog_id.to_string()
}

fn command_matches_exe(cmd: Option<String>, exe: &str) -> bool {
    match cmd {
        Some(c) => c.to_ascii_lowercase().contains(&exe.to_ascii_lowercase()),
        None => false,
    }
}

pub fn status() -> WindowsIntegrationStatus {
    let exe = current_exe_str().unwrap_or_default();
    let file_assoc_registered = command_matches_exe(
        query_reg_str(r"Software\Classes\EMDE.Markdown\shell\open\command", None),
        &exe,
    ) && query_reg_str(r"Software\RegisteredApplications", Some("EMDE")).is_some();

    let context_menu_registered = command_matches_exe(
        query_reg_str(r"Software\Classes\*\shell\EMDE\command", None),
        &exe,
    ) && command_matches_exe(
        query_reg_str(r"Software\Classes\Directory\shell\EMDE\command", None),
        &exe,
    );

    let cli_path_registered = cli_bin_dir()
        .ok()
        .map(|bin_dir| {
            let cmd_file = bin_dir.join("emde.cmd");
            let bin_str = bin_dir.to_string_lossy().to_ascii_lowercase();
            let path_env = query_reg_str("Environment", Some("Path")).unwrap_or_default();
            let in_path = path_env
                .split(';')
                .any(|seg| seg.trim().trim_end_matches('\\').to_ascii_lowercase() == bin_str);
            cmd_file.is_file() && in_path
        })
        .unwrap_or(false);

    let default_md_prog_id = query_reg_str(
        r"Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\.md\UserChoice",
        Some("ProgId"),
    )
    .or_else(|| query_reg_str(r"Software\Classes\.md", None))
    .unwrap_or_default();

    let is_default_md = default_md_prog_id.to_ascii_lowercase().contains("emde");
    let default_md_label = friendly_prog_id_label(&default_md_prog_id);

    WindowsIntegrationStatus {
        supported: true,
        exe_path: exe,
        file_assoc_registered,
        context_menu_registered,
        cli_path_registered,
        default_md_prog_id,
        default_md_label,
        is_default_md,
    }
}

pub fn set_file_associations(enabled: bool) -> Result<WindowsIntegrationStatus, String> {
    let exe = current_exe_str()?;
    let exe_name = Path::new(&exe)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("EMDE.exe");

    if enabled {
        let md_icon = ensure_md_icon_file()?;
        let open_cmd = format!("\"{exe}\" \"%1\"");

        // 1. EMDE.Markdown ProgID
        set_reg_str(r"Software\Classes\EMDE.Markdown", None, "EMDE Markdown 文档", false)?;
        set_reg_str(
            r"Software\Classes\EMDE.Markdown",
            Some("FriendlyTypeName"),
            "EMDE Markdown 文档",
            false,
        )?;
        set_reg_str(
            r"Software\Classes\EMDE.Markdown\DefaultIcon",
            None,
            &format!("\"{md_icon}\",0"),
            false,
        )?;
        set_reg_str(
            r"Software\Classes\EMDE.Markdown\shell\open\command",
            None,
            &open_cmd,
            false,
        )?;

        // 2. Applications\<exe_name> (shows cleanly in Windows Open With dialog)
        let app_key = format!(r"Software\Classes\Applications\{exe_name}");
        set_reg_str(
            &app_key,
            Some("FriendlyAppName"),
            "EMDE — 嵌入式 Markdown 编辑器",
            false,
        )?;
        set_reg_str(&format!(r"{app_key}\DefaultIcon"), None, &format!("\"{exe}\",0"), false)?;
        set_reg_str(&format!(r"{app_key}\shell\open\command"), None, &open_cmd, false)?;
        for ext in SUPPORTED_EXTENSIONS {
            set_reg_str(&format!(r"{app_key}\SupportedTypes"), Some(ext), "", false)?;
        }

        // 3. OpenWithProgids for Markdown extensions
        for ext in MD_EXTENSIONS {
            set_reg_str(
                &format!(r"Software\Classes\{ext}\OpenWithProgids"),
                Some("EMDE.Markdown"),
                "",
                false,
            )?;
        }

        // 4. Default Programs Capabilities (enables Windows 10/11 Settings -> Default Apps)
        set_reg_str(r"Software\EMDE\Capabilities", Some("ApplicationName"), "EMDE", false)?;
        set_reg_str(
            r"Software\EMDE\Capabilities",
            Some("ApplicationDescription"),
            "EMDE — 嵌入式 Markdown 编辑器",
            false,
        )?;
        set_reg_str(
            r"Software\EMDE\Capabilities",
            Some("ApplicationIcon"),
            &format!("\"{exe}\",0"),
            false,
        )?;
        for ext in MD_EXTENSIONS {
            set_reg_str(
                r"Software\EMDE\Capabilities\FileAssociations",
                Some(ext),
                "EMDE.Markdown",
                false,
            )?;
        }
        set_reg_str(
            r"Software\RegisteredApplications",
            Some("EMDE"),
            r"Software\EMDE\Capabilities",
            false,
        )?;
    } else {
        delete_reg_tree(r"Software\Classes\EMDE.Markdown");
        delete_reg_tree(&format!(r"Software\Classes\Applications\{exe_name}"));
        delete_reg_tree(r"Software\EMDE");
        delete_reg_value(r"Software\RegisteredApplications", "EMDE");
        for ext in MD_EXTENSIONS {
            delete_reg_value(&format!(r"Software\Classes\{ext}\OpenWithProgids"), "EMDE.Markdown");
        }
    }

    notify_assoc_changed();
    Ok(status())
}

pub fn set_explorer_context_menu(enabled: bool) -> Result<WindowsIntegrationStatus, String> {
    let exe = current_exe_str()?;
    let icon_val = format!("\"{exe}\",0");

    if enabled {
        // Files
        set_reg_str(r"Software\Classes\*\shell\EMDE", None, "使用 EMDE 打开", false)?;
        set_reg_str(r"Software\Classes\*\shell\EMDE", Some("Icon"), &icon_val, false)?;
        set_reg_str(
            r"Software\Classes\*\shell\EMDE\command",
            None,
            &format!("\"{exe}\" \"%1\""),
            false,
        )?;

        // Folders
        set_reg_str(r"Software\Classes\Directory\shell\EMDE", None, "使用 EMDE 打开", false)?;
        set_reg_str(r"Software\Classes\Directory\shell\EMDE", Some("Icon"), &icon_val, false)?;
        set_reg_str(
            r"Software\Classes\Directory\shell\EMDE\command",
            None,
            &format!("\"{exe}\" \"%1\""),
            false,
        )?;

        // Folder background (best-effort: some third-party shell tools lock Directory\Background\shell read-only)
        if set_reg_str(
            r"Software\Classes\Directory\Background\shell\EMDE",
            None,
            "使用 EMDE 打开",
            false,
        )
        .is_ok()
        {
            let _ = set_reg_str(
                r"Software\Classes\Directory\Background\shell\EMDE",
                Some("Icon"),
                &icon_val,
                false,
            );
            let _ = set_reg_str(
                r"Software\Classes\Directory\Background\shell\EMDE\command",
                None,
                &format!("\"{exe}\" \"%V\""),
                false,
            );
        }
    } else {
        delete_reg_tree(r"Software\Classes\*\shell\EMDE");
        delete_reg_tree(r"Software\Classes\Directory\shell\EMDE");
        delete_reg_tree(r"Software\Classes\Directory\Background\shell\EMDE");
    }

    notify_assoc_changed();
    Ok(status())
}

pub fn set_cli_path_integration(enabled: bool) -> Result<WindowsIntegrationStatus, String> {
    let exe = current_exe_str()?;
    let bin_dir = cli_bin_dir()?;
    let bin_str = bin_dir.to_string_lossy().replace('/', "\\");
    let cmd_path = bin_dir.join("emde.cmd");

    // Fail closed on any real registry read error (permissions, unexpected type, etc.)
    // so we NEVER overwrite an existing user PATH with a truncated value.
    let existing = query_reg_str_checked("Environment", Some("Path"))
        .map_err(|e| format!("读取当前用户 PATH 失败，已中止修改以防覆盖现有环境变量：{e}"))?
        .unwrap_or_default();
    let mut segments: Vec<String> = existing
        .split(';')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let norm_target = bin_str.trim_end_matches('\\').to_ascii_lowercase();

    if enabled {
        fs::create_dir_all(&bin_dir).map_err(|e| format!("创建命令行 shim 目录失败：{e}"))?;
        let shim = format!("@echo off\r\nstart \"\" \"{exe}\" %*\r\n");
        fs::write(&cmd_path, shim).map_err(|e| format!("写入 emde.cmd 失败：{e}"))?;

        let already = segments
            .iter()
            .any(|s| s.trim_end_matches('\\').to_ascii_lowercase() == norm_target);
        if !already {
            segments.push(bin_str);
            set_reg_str("Environment", Some("Path"), &segments.join(";"), true)?;
            notify_env_changed();
        }
    } else {
        let _ = fs::remove_file(&cmd_path);
        let before_len = segments.len();
        segments.retain(|s| s.trim_end_matches('\\').to_ascii_lowercase() != norm_target);
        if segments.len() != before_len {
            set_reg_str("Environment", Some("Path"), &segments.join(";"), true)?;
            notify_env_changed();
        }
    }

    Ok(status())
}

pub fn open_default_apps() -> Result<(), String> {
    const SW_SHOWNORMAL: i32 = 1;
    let op = to_wide("open");
    let target = to_wide("ms-settings:defaultapps");
    let rc = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            op.as_ptr(),
            target.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    if rc > 32 {
        Ok(())
    } else {
        Err(format!("无法打开 Windows 默认应用设置 (code={rc})"))
    }
}
