use emde_code::cache::{invalidate_workspace, with_validation_scope};
use emde_code::macros::{
    collect_project_defines, collect_project_defines_shared, evaluate_enum_constant, evaluate_macro,
};
use emde_code::references::find_references;
use emde_code::symbols::{find_symbol_in_project_at, list_project_symbols};
use std::fs;
use std::thread;
use std::time::Duration;
use tempfile::tempdir;

#[test]
fn rapid_same_length_overwrite_inside_racy_window_never_returns_stale_data() {
    let tmp = tempdir().unwrap();
    let root = tmp.path();
    let inc = root.join("inc");
    fs::create_dir_all(&inc).unwrap();

    let hdr = inc.join("regs.h");
    fs::write(
        &hdr,
        "#define TIM1_CR1_INIT 0x1111U\ntypedef enum { MODE_ALPHA = 1 } Mode_t;\n",
    )
    .unwrap();

    // Warm cache immediately after write (within the Windows 15.625ms / 30ms racy window)
    let defs1 = collect_project_defines(root, None, &[], None);
    assert_eq!(evaluate_macro("TIM1_CR1_INIT", &defs1).unwrap().numeric_value, Some(0x1111));
    assert_eq!(
        evaluate_enum_constant(root, None, "MODE_ALPHA", &defs1, None)
            .unwrap()
            .numeric_value,
        Some(1)
    );

    // Overwrite immediately (< 1ms) with IDENTICAL byte length!
    fs::write(
        &hdr,
        "#define TIM1_CR1_INIT 0x2222U\ntypedef enum { MODE_ALPHA = 7 } Mode_t;\n",
    )
    .unwrap();

    let defs2 = collect_project_defines(root, None, &[], None);
    assert_eq!(
        evaluate_macro("TIM1_CR1_INIT", &defs2).unwrap().numeric_value,
        Some(0x2222),
        "racy-window same-length #define overwrite must invalidate cache immediately"
    );
    assert_eq!(
        evaluate_enum_constant(root, None, "MODE_ALPHA", &defs2, None)
            .unwrap()
            .numeric_value,
        Some(7),
        "racy-window same-length enum overwrite must invalidate cache immediately"
    );

    let sym = find_symbol_in_project_at(root, None, "TIM1_CR1_INIT", None, "c", None, None, None, None)
        .expect("macro symbol should be found");
    assert!(
        sym.signature.contains("0x2222U"),
        "symbol signature should reflect updated value, got: {}",
        sym.signature
    );
}

#[test]
fn post_racy_window_edits_file_additions_deletions_and_renames_invalidate_cleanly() {
    let tmp = tempdir().unwrap();
    let root = tmp.path();
    let src_dir = root.join("src");
    fs::create_dir_all(&src_dir).unwrap();

    let mod_a = src_dir.join("mod_a.c");
    fs::write(
        &mod_a,
        "#define GAIN_KP 10U\nvoid FOC_Run(void) { int x = GAIN_KP; (void)x; }\n",
    )
    .unwrap();

    // Sleep past 30ms racy window so cache enters the steady-state zero-disk-read fast path
    thread::sleep(Duration::from_millis(45));

    let defs_warm = collect_project_defines_shared(root, None, &[], None);
    assert_eq!(evaluate_macro("GAIN_KP", &defs_warm).unwrap().numeric_value, Some(10));
    let defs_warm_2 = collect_project_defines_shared(root, None, &[], None);
    assert!(
        std::sync::Arc::ptr_eq(&defs_warm, &defs_warm_2),
        "steady-state warm lookup should reuse the exact same Arc without cloning"
    );

    // 1. Edit existing file after racy window -> mtime/size change invalidates cache
    fs::write(
        &mod_a,
        "#define GAIN_KP 42U\nvoid FOC_Run(void) { int x = GAIN_KP + 1; (void)x; }\n",
    )
    .unwrap();
    let defs_edited = collect_project_defines_shared(root, None, &[], None);
    assert_eq!(evaluate_macro("GAIN_KP", &defs_edited).unwrap().numeric_value, Some(42));

    // 2. Add a new file in a nested directory -> immediately visible to macros, symbols, references
    let nested = src_dir.join("drivers");
    fs::create_dir_all(&nested).unwrap();
    let mod_b = nested.join("can_drv.c");
    fs::write(
        &mod_b,
        "#define CAN_BAUD 500000U\nvoid CAN_Init(void) { FOC_Run(); }\n",
    )
    .unwrap();

    let defs_added = collect_project_defines(root, None, &[], None);
    assert_eq!(evaluate_macro("CAN_BAUD", &defs_added).unwrap().numeric_value, Some(500000));
    let syms = list_project_symbols(root, None, 100);
    assert!(syms.iter().any(|s| s.name == "CAN_Init"));
    let refs = find_references(root, root, "FOC_Run", &[]);
    let refs_json = serde_json::to_string(&refs).unwrap();
    assert!(
        refs_json.contains("can_drv.c"),
        "newly added file must appear in reference search, got: {refs_json}"
    );

    // 3. Rename file without changing content/mtime -> macro source_file & symbols reflect new path
    let mod_b_renamed = nested.join("can_bus.c");
    fs::rename(&mod_b, &mod_b_renamed).unwrap();
    let defs_renamed = collect_project_defines(root, None, &[], None);
    assert_eq!(
        defs_renamed
            .get("CAN_BAUD")
            .and_then(|m| m.source_file.as_deref()),
        Some("src/drivers/can_bus.c"),
        "pure file rename must update cached MacroDef.source_file"
    );
    let can_sym = find_symbol_in_project_at(root, None, "CAN_Init", None, "c", None, None, None, None)
        .expect("CAN_Init should still be found after rename");
    assert_eq!(can_sym.rel_path, "src/drivers/can_bus.c");

    // 4. Delete file -> disappears immediately
    fs::remove_file(&mod_b_renamed).unwrap();
    let defs_deleted = collect_project_defines(root, None, &[], None);
    assert!(!defs_deleted.contains_key("CAN_BAUD"));
    let syms_after_del = list_project_symbols(root, None, 100);
    assert!(!syms_after_del.iter().any(|s| s.name == "CAN_Init"));
}

#[test]
fn explicit_invalidate_workspace_is_scoped_and_validation_scope_deduplicates_safely() {
    let tmp_a = tempdir().unwrap();
    let tmp_b = tempdir().unwrap();
    let file_a = tmp_a.path().join("a.h");
    let file_b = tmp_b.path().join("b.h");
    fs::write(&file_a, "#define WS_TAG 100U\n").unwrap();
    fs::write(&file_b, "#define WS_TAG 200U\n").unwrap();

    thread::sleep(Duration::from_millis(45));

    let (a1, b1) = with_validation_scope(|| {
        let a = collect_project_defines_shared(tmp_a.path(), None, &[], None);
        let b = collect_project_defines_shared(tmp_b.path(), None, &[], None);
        (a, b)
    });
    assert_eq!(evaluate_macro("WS_TAG", &a1).unwrap().numeric_value, Some(100));
    assert_eq!(evaluate_macro("WS_TAG", &b1).unwrap().numeric_value, Some(200));

    // Invalidate workspace A only -> workspace B's cached Arc remains intact
    invalidate_workspace(tmp_a.path());
    let b2 = collect_project_defines_shared(tmp_b.path(), None, &[], None);
    assert!(
        std::sync::Arc::ptr_eq(&b1, &b2),
        "invalidating workspace A must not evict workspace B's cached defines"
    );
    let a2 = collect_project_defines_shared(tmp_a.path(), None, &[], None);
    assert!(
        !std::sync::Arc::ptr_eq(&a1, &a2),
        "invalidating workspace A must force fresh rebuild for workspace A"
    );
    assert_eq!(evaluate_macro("WS_TAG", &a2).unwrap().numeric_value, Some(100));
}

#[test]
fn gbk_headers_verbatim_invalidation_and_uncapped_220_file_scan() {
    let tmp = tempdir().unwrap();
    let root = tmp.path();

    // 1. GBK-encoded header with Chinese comments must decode cleanly instead of being silently skipped
    let gbk_src = "/* 串口波特率配置 */\n#define GBK_UART_BAUD 115200U\n";
    let (gbk_bytes, _, _) = encoding_rs::GB18030.encode(gbk_src);
    fs::write(root.join("gbk_uart.h"), &*gbk_bytes).unwrap();

    // 2. Write 210 filler headers + a late header beyond the old 120/180 caps
    for i in 0..210 {
        fs::write(
            root.join(format!("a_pad_{i:03}.h")),
            format!("#define PAD_VAL_{i} {i}U\n"),
        )
        .unwrap();
    }
    fs::write(
        root.join("z_late_220.h"),
        "#define LATE_FILE_MACRO 0xCAFEU\ntypedef struct { unsigned int late_field; } LateStruct_t;\n",
    )
    .unwrap();

    let defs = collect_project_defines(root, None, &[], None);
    assert_eq!(
        evaluate_macro("GBK_UART_BAUD", &defs).and_then(|m| m.numeric_value),
        Some(115200)
    );
    assert_eq!(
        evaluate_macro("LATE_FILE_MACRO", &defs).and_then(|m| m.numeric_value),
        Some(0xCAFE),
        "project macro scan must not silently truncate beyond 180 files"
    );

    let sym = find_symbol_in_project_at(
        root,
        None,
        "LateStruct_t",
        None,
        "c",
        None,
        None,
        None,
        None,
    )
    .expect("struct in file #212 must be found");
    assert_eq!(sym.rel_path, "z_late_220.h");

    // 3. Invalidating with canonicalized path (which has \\?\ prefix on Windows) must evict cache
    let canon = fs::canonicalize(root).unwrap();
    let shared1 = collect_project_defines_shared(root, None, &[], None);
    invalidate_workspace(&canon);
    let shared2 = collect_project_defines_shared(root, None, &[], None);
    assert!(
        !std::sync::Arc::ptr_eq(&shared1, &shared2),
        "invalidate_workspace with canonical/verbatim path must match cached entries"
    );
}
