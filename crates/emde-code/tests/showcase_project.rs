use std::fs;
use std::path::PathBuf;

use emde_code::layout::{compute_struct_layouts, AbiSpec};
use emde_code::macros::{collect_project_defines, evaluate_macro, find_inactive_regions};
use emde_code::symbols::{extract_symbol_source, find_symbol_in_project};
use emde_core::anchor::check_document_anchors;
use emde_core::workspace::discover_workspace;

fn showcase_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join("examples/stm32-foc-motor-controller")
        .canonicalize()
        .expect("examples/stm32-foc-motor-controller must exist")
}

#[test]
fn showcase_project_macros_anchors_inactive_layouts_and_symbols() {
    let root = showcase_root();
    let discovery = discover_workspace(&root).expect("discover showcase workspace");
    let proj_root = discovery
        .config
        .project_root
        .as_deref()
        .map(|p| root.join(p));

    let extra_args = discovery
        .config
        .code
        .as_ref()
        .map(|c| c.extra_args.as_slice())
        .unwrap_or(&[]);
    let cli_defines: Vec<(String, String)> = extra_args
        .iter()
        .filter_map(|a| a.strip_prefix("-D"))
        .map(|rest| match rest.split_once('=') {
            Some((k, v)) => (k.to_string(), v.to_string()),
            None => (rest.to_string(), "1".to_string()),
        })
        .collect();

    // 1. Nested firmware macros evaluated by real Rust macro engine
    let defs = collect_project_defines(&root, proj_root.as_deref(), &cli_defines, None);
    assert_eq!(
        evaluate_macro("TIM1_CR1_INIT", &defs).and_then(|m| m.numeric_value),
        Some(0x00a1)
    );
    assert_eq!(
        evaluate_macro("TIM1_BDTR_INIT", &defs).and_then(|m| m.numeric_value),
        Some(0x902a)
    );
    assert_eq!(
        evaluate_macro("FAULT_CRITICAL_MASK", &defs).and_then(|m| m.numeric_value),
        Some(0x0083)
    );
    assert_eq!(
        evaluate_macro("PWM_ARR_PERIOD", &defs).and_then(|m| m.numeric_value),
        Some(4200)
    );
    assert_eq!(
        evaluate_macro("AS5048A_ANGLE_MASK", &defs).and_then(|m| m.numeric_value),
        Some(0x3fff)
    );

    // 2. Synced and deliberately drifted anchors verified by real Rust anchor + symbol locator
    let doc1 = fs::read_to_string(root.join("docs/01-foc-architecture.md")).unwrap();
    let a1 = check_document_anchors(
        &root,
        &discovery.config,
        Some("docs/01-foc-architecture.md"),
        &doc1,
        extract_symbol_source,
    );
    assert_eq!(a1.len(), 2);
    assert_eq!(a1[0].locator_value, "FOC_StepCurrentLoop");
    assert_eq!(a1[0].status, "synced");
    assert_eq!(a1[1].locator_value, "svpwm_sector_calc");
    assert_eq!(a1[1].status, "drifted");
    assert!(a1[1].diff.as_ref().unwrap().added > 0);

    let doc2 = fs::read_to_string(root.join("docs/02-can-protocol-and-memory.md")).unwrap();
    let a2 = check_document_anchors(
        &root,
        &discovery.config,
        Some("docs/02-can-protocol-and-memory.md"),
        &doc2,
        extract_symbol_source,
    );
    assert_eq!(a2.len(), 1);
    assert_eq!(a2[0].locator_value, "CAN_PackTelemetry");
    assert_eq!(a2[0].status, "synced");

    let doc3 = fs::read_to_string(root.join("docs/03-bringup-and-proofread.md")).unwrap();
    let a3 = check_document_anchors(
        &root,
        &discovery.config,
        Some("docs/03-bringup-and-proofread.md"),
        &doc3,
        extract_symbol_source,
    );
    assert_eq!(a3.len(), 1);
    assert_eq!(a3[0].locator_value, "spi_angle_decode");
    assert_eq!(a3[0].status, "drifted");

    // 3. Inactive #else and #if 0 branches in foc_core.c
    let foc_core = fs::read_to_string(root.join("firmware/Core/Src/foc_core.c")).unwrap();
    let inactive = find_inactive_regions(&foc_core, &defs);
    assert_eq!(inactive.len(), 2);

    // 4. Multi-ABI C struct layouts (32-bit vs 64-bit vs Pack(1)) & packed CAN frame
    let types_h = fs::read_to_string(root.join("firmware/Core/Inc/foc_types.h")).unwrap();
    let arm32 = compute_struct_layouts(&types_h, &AbiSpec::default(), &defs);
    let x64 = compute_struct_layouts(
        &types_h,
        &AbiSpec {
            pointer_bits: 64,
            endian: "little".to_string(),
            pack: None,
        },
        &defs,
    );
    let packed = compute_struct_layouts(
        &types_h,
        &AbiSpec {
            pointer_bits: 32,
            endian: "little".to_string(),
            pack: Some(1),
        },
        &defs,
    );
    let cfg32 = arm32.iter().find(|s| s.name == "FocMotorConfig_t").unwrap();
    let cfg64 = x64.iter().find(|s| s.name == "FocMotorConfig_t").unwrap();
    let cfg_pack = packed.iter().find(|s| s.name == "FocMotorConfig_t").unwrap();
    assert!(cfg32.padding_bytes > 0);
    assert!(cfg64.total_size > cfg32.total_size);
    assert_eq!(cfg_pack.padding_bytes, 0);

    let can_frame = arm32.iter().find(|s| s.name == "CanTelemetryFrame_t").unwrap();
    assert_eq!(can_frame.total_size, 8);
    assert_eq!(can_frame.padding_bytes, 0);
    assert!(can_frame.packed_detected);

    // 5. Cross-file symbol & struct field jumps
    let can_loc = find_symbol_in_project(
        &root,
        proj_root.as_deref(),
        "CAN_PackTelemetry",
        Some(&foc_core),
        "c",
    )
    .expect("CAN_PackTelemetry");
    assert_eq!(can_loc.rel_path, "firmware/Core/Src/can_proto.c");

    let raw_angle = find_symbol_in_project(
        &root,
        proj_root.as_deref(),
        "raw_angle",
        Some(&foc_core),
        "c",
    )
    .expect("raw_angle");
    assert_eq!(raw_angle.name, "MotorState_t.raw_angle");
    assert_eq!(raw_angle.rel_path, "firmware/Core/Inc/foc_types.h");

    let pole_pairs = find_symbol_in_project(
        &root,
        proj_root.as_deref(),
        "pole_pairs",
        Some(&foc_core),
        "c",
    )
    .expect("pole_pairs");
    assert_eq!(pole_pairs.name, "FocMotorConfig_t.pole_pairs");
    assert_eq!(pole_pairs.rel_path, "firmware/Core/Inc/foc_types.h");
}
