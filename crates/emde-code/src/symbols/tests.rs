use super::ast_scope::infer_receiver_struct_type_ast;
use super::peek::*;
use super::*;
use crate::layout::AbiSpec;
use crate::macros::MacroEvalResult;
use std::collections::HashMap;

#[test]
fn extracts_c_function_struct_and_macro_symbols() {
    let src = r#"#define UART_CR1_UE (1U << 13)

typedef struct {
uint32_t baudrate;
uint16_t rx_buf_size;
} UartConfig_t;

void UART_Init(UartConfig_t *huart) {
huart->baudrate = 115200;
}
"#;
    let (s1, e1, fn_snip) = extract_symbol_source("c", src, "UART_Init").unwrap();
    assert_eq!(s1, 8);
    assert_eq!(e1, 10);
    assert!(fn_snip.contains("huart->baudrate = 115200;"));

    let (s2, e2, st_snip) = extract_symbol_source("c", src, "UartConfig_t").unwrap();
    assert_eq!(s2, 3);
    assert_eq!(e2, 6);
    assert!(st_snip.contains("rx_buf_size"));

    let (s3, e3, mac_snip) = extract_symbol_source("c", src, "UART_CR1_UE").unwrap();
    assert_eq!(s3, 1);
    assert_eq!(e3, 1);
    assert!(mac_snip.contains("1U << 13"));

    // Adjacent #define lines MUST NEVER bleed into the following #define line
    let adj_macros = "#define USART_CR1_RE   (1U << 2)\n#define USART_CR1_INIT (USART_CR1_RE)\n";
    let (ms, me, m_snip) = extract_symbol_source("c", adj_macros, "USART_CR1_RE").unwrap();
    assert_eq!(ms, 1);
    assert_eq!(me, 1);
    assert_eq!(m_snip, "#define USART_CR1_RE   (1U << 2)");

    // Verify struct member field lookup and receiver type inference
    let mut parser = make_parser(SupportedLang::C).unwrap();
    let tree = parser.parse(src, None).unwrap();
    let (st_name, field_line, field_sig) =
        find_struct_field_in_tree(tree.root_node(), src.as_bytes(), "baudrate", Some("UartConfig_t"))
            .unwrap();
    assert_eq!(st_name, "UartConfig_t");
    assert_eq!(field_line, 4);
    assert!(field_sig.contains("uint32_t baudrate"));
    assert_eq!(
        infer_receiver_struct_type_ast(tree.root_node(), src.as_bytes(), "baudrate").as_deref(),
        Some("UartConfig_t")
    );
}

#[test]
fn resolves_local_stack_vars_and_never_misjumps_to_caller_functions() {
    let snippet = r#"void FOC_StepCurrentLoop(MotorState_t *motor, const FocMotorConfig_t *cfg) {
uint16_t ccr_abc[3] = { 2100U, 2100U, 2100U };
uint32_t reg_snapshot = 0x000000A1U;
FOC_Log(reg_snapshot);
ccr_abc[0] = (uint16_t)(reg_snapshot & 0xFFFFU);
if (motor->vbus_mv > 30000U) {
    return;
}
}
"#;
    let tmp = Path::new(".");
    let use_loc = find_symbol_in_project_at(
        tmp,
        None,
        "reg_snapshot",
        Some(snippet),
        "c",
        Some(4),
        Some(14),
        None,
        None,
    )
    .expect("should resolve local stack variable usage to declaration line");
    assert_eq!(use_loc.name, "reg_snapshot");
    assert_eq!(use_loc.kind, "local");
    assert_eq!(use_loc.start_line, 3);

    let arr_loc = find_symbol_in_project_at(
        tmp,
        None,
        "ccr_abc",
        Some(snippet),
        "c",
        Some(5),
        Some(6),
        None,
        None,
    )
    .expect("should resolve local array variable usage");
    assert_eq!(arr_loc.start_line, 2);

    let self_decl = find_symbol_in_project_at(
        tmp,
        None,
        "reg_snapshot",
        Some(snippet),
        "c",
        Some(3),
        Some(16),
        None,
        None,
    )
    .expect("clicking on own declaration should jump to that declaration line for crisp feedback");
    assert_eq!(self_decl.name, "reg_snapshot");
    assert_eq!(self_decl.kind, "local");
    assert_eq!(self_decl.start_line, 3);

    let param_loc = find_symbol_in_project_at(
        tmp,
        None,
        "motor",
        Some(snippet),
        "c",
        Some(6),
        Some(10),
        None,
        None,
    )
    .expect("should resolve parameter usage");
    assert_eq!(param_loc.kind, "parameter");
    assert_eq!(param_loc.start_line, 1);
}

#[test]
fn enriches_clangd_typedef_struct_to_full_block_and_keeps_field_single_line() {
    let header = r#"typedef struct {
uint8_t  pole_pairs;
uint16_t phase_r_mohm;
void     *hal_tim_handle;
} FocMotorConfig_t;
"#;
    let (name, kind, s, e) = enrich_definition_span("c", header, "FocMotorConfig_t", 5, None);
    assert_eq!(name, "FocMotorConfig_t");
    assert_eq!(kind, "struct");
    assert_eq!((s, e), (1, 5));

    let (fname, fkind, fs, fe) = enrich_definition_span("c", header, "hal_tim_handle", 4, None);
    assert_eq!(fname, "FocMotorConfig_t.hal_tim_handle");
    assert_eq!(fkind, "field");
    assert_eq!((fs, fe), (4, 4));

    let fn_src = "void FOC_StepCurrentLoop(MotorState_t *motor, const FocMotorConfig_t *cfg) {\n}\n";
    let (pname, pkind, ps, pe) = enrich_definition_span("c", fn_src, "motor", 1, Some(40));
    assert_eq!(pname, "motor");
    assert_eq!(pkind, "parameter");
    assert_eq!((ps, pe), (1, 1));
}

#[test]
fn builds_layered_embedded_peek_cards_across_all_symbol_kinds() {
    let header = r#"/* 电机静态标定参数 */
typedef struct {
uint8_t  pole_pairs;
uint16_t phase_r_mohm; /* 相电阻 (mOhm) */
uint32_t phase_l_uh;
uint32_t mode : 3;     /* 运行模式位域 */
uint16_t ccr_abc[3];
} FocMotorConfig_t;
"#;
    let abi = AbiSpec::default();
    let pack1_abi = AbiSpec { pointer_bits: 32, endian: "little".to_string(), pack: Some(1) };
    let defines = HashMap::new();

    // 1. Struct type itself -> shows size + pad + doc comment + short header name
    let struct_loc = SymbolLocation {
        name: "FocMotorConfig_t".to_string(),
        kind: "struct".to_string(),
        origin: SymbolOrigin::WorkspaceFile {
            rel_path: "firmware/Core/Inc/foc_types.h".to_string(),
        },
        file_path: "foc_types.h".to_string(),
        rel_path: "firmware/Core/Inc/foc_types.h".to_string(),
        start_line: 2,
        end_line: 8,
        signature: "typedef struct {".to_string(),
        context_lines: build_context_lines(header, 2, 8, 50),
        source_engine: "tree-sitter".to_string(),
        language: None,
    };
    let peek_st = build_symbol_peek_info(
        "FocMotorConfig_t",
        Some(&struct_loc),
        None,
        None,
        &abi,
        &defines,
        Path::new("."),
        None,
        None,
    )
    .unwrap();
    assert_eq!(peek_st.kind, "struct");
    assert_eq!(peek_st.signature, "typedef struct FocMotorConfig_t");
    assert_eq!(peek_st.scope_label.as_deref(), Some("foc_types.h"));
    assert!(peek_st.meta_right.as_deref().unwrap().contains("pad"));
    assert_eq!(peek_st.doc_comment.as_deref(), Some("电机静态标定参数"));
    let preview_fields = peek_st.struct_fields.as_ref().expect("struct hover should include field preview");
    assert!(preview_fields.iter().any(|r| !r.is_padding && r.offset == "+0x00"));
    assert!(preview_fields.iter().any(|r| r.is_padding && r.type_name == "pad"));
    assert_eq!(peek_st.struct_fields_omitted, None);

    // CurrentDocument-origin struct supplies truthful "当前文档" scope_label (zero orphan dot)
    let mut doc_struct_loc = struct_loc.clone();
    doc_struct_loc.origin = SymbolOrigin::CurrentDocument;
    let peek_doc_st = build_symbol_peek_info(
        "FocMotorConfig_t",
        Some(&doc_struct_loc),
        None,
        None,
        &abi,
        &defines,
        Path::new("."),
        None,
        None,
    )
    .unwrap();
    assert_eq!(peek_doc_st.scope_label.as_deref(), Some("当前文档"));
    assert!(peek_doc_st.struct_fields.is_some());

    // Large struct (> 8 fields) caps preview rows and reports omitted real field count
    let big_src = "typedef struct {\n  uint32_t r0;\n  uint32_t r1;\n  uint32_t r2;\n  uint32_t r3;\n  uint32_t r4;\n  uint32_t r5;\n  uint32_t r6;\n  uint32_t r7;\n  uint32_t r8;\n  uint32_t r9;\n  uint32_t r10;\n  uint32_t r11;\n} BigRegs_t;\n";
    let big_loc = SymbolLocation {
        name: "BigRegs_t".to_string(),
        kind: "struct".to_string(),
        origin: SymbolOrigin::CurrentSnippet,
        file_path: String::new(),
        rel_path: String::new(),
        start_line: 1,
        end_line: 14,
        signature: "typedef struct {".to_string(),
        context_lines: build_context_lines(big_src, 1, 14, 50),
        source_engine: "tree-sitter".to_string(),
        language: None,
    };
    let peek_big = build_symbol_peek_info(
        "BigRegs_t",
        Some(&big_loc),
        None,
        None,
        &abi,
        &defines,
        Path::new("."),
        None,
        None,
    )
    .unwrap();
    assert_eq!(peek_big.scope_label.as_deref(), Some("当前代码块"));
    assert_eq!(peek_big.struct_fields.as_ref().map(|v| v.len()), Some(8));
    assert_eq!(peek_big.struct_fields_omitted, Some(4));

    // Non-default pack(1) ABI hint appears cleanly on struct card
    let peek_st_pack1 = build_symbol_peek_info(
        "FocMotorConfig_t",
        Some(&struct_loc),
        None,
        None,
        &pack1_abi,
        &defines,
        Path::new("."),
        None,
        None,
    )
    .unwrap();
    assert!(peek_st_pack1.meta_right.as_deref().unwrap().contains("pack(1)"));

    // 2. Fixed-width scalar struct field (`uint16_t phase_r_mohm`) -> offset ONLY (NO `2 B`!), plus inline unit comment!
    let field_loc = SymbolLocation {
        name: "FocMotorConfig_t.phase_r_mohm".to_string(),
        kind: "field".to_string(),
        origin: SymbolOrigin::WorkspaceFile {
            rel_path: "firmware/Core/Inc/foc_types.h".to_string(),
        },
        file_path: "foc_types.h".to_string(),
        rel_path: "firmware/Core/Inc/foc_types.h".to_string(),
        start_line: 4,
        end_line: 4,
        signature: "uint16_t phase_r_mohm; /* 相电阻 (mOhm) */".to_string(),
        context_lines: build_context_lines(header, 4, 4, 50),
        source_engine: "tree-sitter".to_string(),
        language: None,
    };
    let peek_fld = build_symbol_peek_info(
        "phase_r_mohm",
        Some(&field_loc),
        None,
        None,
        &abi,
        &defines,
        Path::new("."),
        None,
        None,
    )
    .unwrap();
    assert_eq!(peek_fld.kind, "field");
    assert_eq!(peek_fld.scope_label.as_deref(), Some("FocMotorConfig_t"));
    assert_eq!(peek_fld.signature, "uint16_t phase_r_mohm");
    assert_eq!(peek_fld.meta_right.as_deref(), Some("+0x02"));
    assert_eq!(peek_fld.doc_comment.as_deref(), Some("相电阻 (mOhm)"));

    // 3. Bitfield member (`uint32_t mode : 3`) -> `+0x08 [2:0]`
    let bf_loc = SymbolLocation {
        name: "FocMotorConfig_t.mode".to_string(),
        kind: "field".to_string(),
        origin: SymbolOrigin::WorkspaceFile {
            rel_path: "firmware/Core/Inc/foc_types.h".to_string(),
        },
        file_path: "foc_types.h".to_string(),
        rel_path: "firmware/Core/Inc/foc_types.h".to_string(),
        start_line: 6,
        end_line: 6,
        signature: "uint32_t mode : 3;".to_string(),
        context_lines: build_context_lines(header, 6, 6, 50),
        source_engine: "tree-sitter".to_string(),
        language: None,
    };
    let peek_bf = build_symbol_peek_info(
        "mode",
        Some(&bf_loc),
        None,
        None,
        &abi,
        &defines,
        Path::new("."),
        None,
        None,
    )
    .unwrap();
    assert_eq!(peek_bf.meta_right.as_deref(), Some("+0x08 [2:0]"));
    assert_eq!(peek_bf.doc_comment.as_deref(), Some("运行模式位域"));

    // 4. Array member (`uint16_t ccr_abc[3]`) -> non-obvious size IS shown (`6 B`)
    let arr_fld_loc = SymbolLocation {
        name: "FocMotorConfig_t.ccr_abc".to_string(),
        kind: "field".to_string(),
        origin: SymbolOrigin::WorkspaceFile {
            rel_path: "firmware/Core/Inc/foc_types.h".to_string(),
        },
        file_path: "foc_types.h".to_string(),
        rel_path: "firmware/Core/Inc/foc_types.h".to_string(),
        start_line: 7,
        end_line: 7,
        signature: "uint16_t ccr_abc[3];".to_string(),
        context_lines: build_context_lines(header, 7, 7, 50),
        source_engine: "tree-sitter".to_string(),
        language: None,
    };
    let peek_arr_fld = build_symbol_peek_info(
        "ccr_abc",
        Some(&arr_fld_loc),
        None,
        None,
        &abi,
        &defines,
        Path::new("."),
        None,
        None,
    )
    .unwrap();
    assert!(peek_arr_fld.meta_right.as_deref().unwrap().contains("6 B"));

    // 5. Parameter `motor` via clangd -> `FOC_StepCurrentLoop(…)`, `MotorState_t *motor`, ZERO struct size/padding!
    let clangd_param = "### param `motor`\n\n---\nType: `MotorState_t *`\n\n---\n```cpp\n// In FOC_StepCurrentLoop\nMotorState_t *motor\n```";
    let peek_param = build_symbol_peek_info(
        "motor",
        None,
        None,
        Some(clangd_param),
        &abi,
        &defines,
        Path::new("."),
        None,
        Some(header),
    )
    .unwrap();
    assert_eq!(peek_param.kind, "param");
    assert_eq!(peek_param.signature, "MotorState_t *motor");
    assert_eq!(peek_param.scope_label.as_deref(), Some("FOC_StepCurrentLoop(…)"));
    assert_eq!(peek_param.meta_right, None);

    // 6. Typedef-hidden pointer parameter (`MotorHandle_t handle` aka `MotorState_t *`) -> shows `sub_type`!
    let clangd_hidden_ptr = "### param `handle`\n\n---\nType: `MotorHandle_t` (aka `MotorState_t *`)\n\n---\n```cpp\n// In FOC_Start\nMotorHandle_t handle\n```";
    let peek_hidden = build_symbol_peek_info(
        "handle",
        None,
        None,
        Some(clangd_hidden_ptr),
        &abi,
        &defines,
        Path::new("."),
        None,
        None,
    )
    .unwrap();
    assert_eq!(peek_hidden.sub_type.as_deref(), Some("MotorState_t *"));

    // 6b. Clangd hover prose (`Parameters:\n\n- ...`, `Passed as motor`) MUST NEVER leak into `doc_comment`
    let clangd_fn_hover = "### function `FOC_ApplyFaultPolicy`\n\n---\n→ `void`\nParameters:\n\n- `MotorState_t * motor`\n- `uint32_t fault_mask`\n\n---\n```cpp\nvoid FOC_ApplyFaultPolicy(MotorState_t *motor, uint32_t fault_mask)\n```";
    let peek_fn = build_symbol_peek_info(
        "FOC_ApplyFaultPolicy",
        None,
        None,
        Some(clangd_fn_hover),
        &abi,
        &defines,
        Path::new("."),
        None,
        None,
    )
    .unwrap();
    assert_eq!(peek_fn.kind, "fn");
    assert_eq!(peek_fn.doc_comment, None);

    let clangd_passed_hover = "### param `motor`\n\n---\nType: `MotorState_t *`\n\nPassed as motor\n\n---\n```cpp\n// In FOC_StepCurrentLoop\nMotorState_t *motor\n```";
    let peek_passed = build_symbol_peek_info(
        "motor",
        None,
        None,
        Some(clangd_passed_hover),
        &abi,
        &defines,
        Path::new("."),
        None,
        None,
    )
    .unwrap();
    assert_eq!(peek_passed.doc_comment, None);

    // 7. Initialized vs uninitialized local stack variables
    let fn_src = r#"void FOC_StepCurrentLoop(MotorState_t *motor) {
uint32_t reg_snapshot = 0x000000A1U;
uint16_t raw_angle;
}
"#;
    let init_loc = SymbolLocation {
        name: "reg_snapshot".to_string(),
        kind: "local".to_string(),
        origin: SymbolOrigin::WorkspaceFile {
            rel_path: "firmware/Core/Src/foc_core.c".to_string(),
        },
        file_path: "foc_core.c".to_string(),
        rel_path: "firmware/Core/Src/foc_core.c".to_string(),
        start_line: 2,
        end_line: 2,
        signature: "uint32_t reg_snapshot = 0x000000A1U;".to_string(),
        context_lines: build_context_lines(fn_src, 2, 2, 50),
        source_engine: "tree-sitter".to_string(),
        language: None,
    };
    let peek_init = build_symbol_peek_info(
        "reg_snapshot",
        Some(&init_loc),
        None,
        None,
        &abi,
        &defines,
        Path::new("."),
        None,
        Some(fn_src),
    )
    .unwrap();
    assert_eq!(peek_init.kind, "local");
    assert_eq!(peek_init.scope_label.as_deref(), Some("FOC_StepCurrentLoop { }"));
    assert_eq!(peek_init.signature, "uint32_t reg_snapshot = 0x000000A1U");
    assert_eq!(peek_init.meta_right, None);

    let uninit_loc = SymbolLocation {
        name: "raw_angle".to_string(),
        kind: "local".to_string(),
        origin: SymbolOrigin::WorkspaceFile {
            rel_path: "firmware/Core/Src/foc_core.c".to_string(),
        },
        file_path: "foc_core.c".to_string(),
        rel_path: "firmware/Core/Src/foc_core.c".to_string(),
        start_line: 3,
        end_line: 3,
        signature: "uint16_t raw_angle;".to_string(),
        context_lines: build_context_lines(fn_src, 3, 3, 50),
        source_engine: "tree-sitter".to_string(),
        language: None,
    };
    let peek_uninit = build_symbol_peek_info(
        "raw_angle",
        Some(&uninit_loc),
        None,
        None,
        &abi,
        &defines,
        Path::new("."),
        None,
        Some(fn_src),
    )
    .unwrap();
    assert_eq!(peek_uninit.kind, "local");
    assert_eq!(peek_uninit.scope_label.as_deref(), Some("FOC_StepCurrentLoop { }"));
    assert_eq!(peek_uninit.meta_right.as_deref(), Some("uninit"));
    assert_eq!(peek_uninit.meta_tone.as_deref(), Some("warn"));

    // 8. Bitmask macros (`bit[13] · 0x2000` & `bits[13:0] · 0x3FFF`) vs plain decimal macro
    let bit_macro = MacroEvalResult {
        name: "USART_CR1_UE".to_string(),
        raw_body: "(1U << 13)".to_string(),
        expanded: "(1U << 13)".to_string(),
        numeric_value: Some(8192),
        hex_value: Some("0x2000".to_string()),
        origin: SymbolOrigin::MacroVirtual,
        source_file: None,
        source_line: None,
    };
    let peek_bit = build_symbol_peek_info(
        "USART_CR1_UE",
        None,
        Some(&bit_macro),
        None,
        &abi,
        &defines,
        Path::new("."),
        None,
        None,
    )
    .unwrap();
    assert_eq!(peek_bit.scope_label.as_deref(), Some("#define"));
    assert_eq!(peek_bit.meta_right.as_deref(), Some("bit[13] · 0x2000"));
    assert_eq!(peek_bit.numeric_value, Some(8192));
    assert_eq!(peek_bit.numeric_raw.as_deref(), Some("(1U << 13)"));

    let range_macro = MacroEvalResult {
        name: "AS5048A_ANGLE_MASK".to_string(),
        raw_body: "0x3FFFU".to_string(),
        expanded: "0x3FFFU".to_string(),
        numeric_value: Some(0x3FFF),
        hex_value: Some("0x3FFF".to_string()),
        origin: SymbolOrigin::MacroVirtual,
        source_file: None,
        source_line: None,
    };
    let peek_range = build_symbol_peek_info(
        "AS5048A_ANGLE_MASK",
        None,
        Some(&range_macro),
        None,
        &abi,
        &defines,
        Path::new("."),
        None,
        None,
    )
    .unwrap();
    assert_eq!(peek_range.meta_right.as_deref(), Some("bits[13:0] · 0x3FFF"));
    assert_eq!(peek_range.numeric_value, Some(0x3FFF));
    assert_eq!(peek_range.numeric_raw.as_deref(), Some("0x3FFFU"));
}

#[test]
fn resolves_c_include_headers_across_include_dirs_and_siblings() {
    assert_eq!(
        parse_include_symbol_name("\"motor_ctrl.h\""),
        Some(("motor_ctrl.h", false))
    );
    assert_eq!(
        parse_include_symbol_name("<stdint.h>"),
        Some(("stdint.h", true))
    );
    assert_eq!(parse_include_symbol_name("MotorState_t"), None);

    let root = std::env::temp_dir().join(format!(
        "emde_inc_test_{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let inc_dir = root.join("firmware/Core/Inc");
    let src_dir = root.join("firmware/Core/Src");
    fs::create_dir_all(&inc_dir).unwrap();
    fs::create_dir_all(&src_dir).unwrap();
    fs::write(
        inc_dir.join("motor_ctrl.h"),
        "/** @brief FOC 电机控制公共头文件 */\n#ifndef MOTOR_CTRL_H\n#define MOTOR_CTRL_H\ntypedef struct { int iq; } MotorState_t;\n#endif\n",
    )
    .unwrap();
    fs::write(
        src_dir.join("local_helper.h"),
        "// 局部辅助定义\n#define HELPER_OK 1\n",
    )
    .unwrap();
    fs::write(
        src_dir.join("can_proto.c"),
        "#include \"motor_ctrl.h\"\n#include \"local_helper.h\"\n",
    )
    .unwrap();

    // 1. Resolves via configured include_dirs
    let (loc, peek) = find_include_in_project(
        &root,
        Some(&root.join("firmware")),
        &["firmware/Core/Inc".to_string()],
        Some("firmware/Core/Src/can_proto.c"),
        "motor_ctrl.h",
        "\"motor_ctrl.h\"",
    )
    .expect("should resolve motor_ctrl.h from include_dirs");
    assert_eq!(loc.kind, "header");
    assert_eq!(loc.name, "motor_ctrl.h");
    assert_eq!(loc.rel_path, "firmware/Core/Inc/motor_ctrl.h");
    assert_eq!(loc.start_line, 1);
    assert_eq!(peek.kind, "header");
    assert_eq!(peek.scope_label.as_deref(), Some("#include"));
    assert_eq!(peek.signature, "firmware/Core/Inc/motor_ctrl.h");
    assert_eq!(peek.meta_right.as_deref(), Some("5 行"));
    assert_eq!(peek.doc_comment.as_deref(), Some("FOC 电机控制公共头文件"));

    // 2. Resolves sibling header relative to current .c file
    let (sib_loc, sib_peek) = find_include_in_project(
        &root,
        Some(&root.join("firmware")),
        &[],
        Some("firmware/Core/Src/can_proto.c"),
        "local_helper.h",
        "\"local_helper.h\"",
    )
    .expect("should resolve sibling local_helper.h");
    assert_eq!(sib_loc.rel_path, "firmware/Core/Src/local_helper.h");
    assert_eq!(sib_peek.doc_comment.as_deref(), Some("局部辅助定义"));

    // 3. Rejects path traversal outside workspace
    assert!(find_include_in_project(
        &root,
        None,
        &[],
        Some("firmware/Core/Src/can_proto.c"),
        "../../../../Windows/System32/drivers/etc/hosts",
        "\"../../../../Windows/System32/drivers/etc/hosts\"",
    )
    .is_none());

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn resolves_cross_language_asm_linker_and_keil_inline_asm_symbols_and_peeks() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    fs::create_dir_all(root.join("firmware/Core/Startup")).unwrap();
    fs::create_dir_all(root.join("firmware/Core/Src")).unwrap();

    let asm_src = r#"/* Startup */
    .equ SCB_CPACR_ADDR, 0xE000ED88 ; FPU CPACR
    .section .isr_vector, "a", %progbits
g_pfnVectors:
    .word _estack
    .word Reset_Handler

    .section .text.Reset_Handler
    .type Reset_Handler, %function
Reset_Handler: /* 复位入口 */
    ldr r0, =_estack
    bl  FOC_StepCurrentLoop
    bx  lr
    .size Reset_Handler, .-Reset_Handler

SysTick_Handler PROC
    push {r0-r3, lr}
    pop  {r0-r3, pc}
    ENDP
"#;
    let ld_src = r#"ENTRY(Reset_Handler)
_estack = ORIGIN(RAM) + LENGTH(RAM); /* 主栈顶 */
_Min_Heap_Size = 0x400;

MEMORY
{
  RAM   (xrw) : ORIGIN = 0x20000000, LENGTH = 128K
  FLASH (rx)  : ORIGIN = 0x08000000, LENGTH = 1024K
}
"#;
    let c_src = r#"extern uint32_t _estack;

void FOC_StepCurrentLoop(void) {
    (void)_estack;
}

__asm void PendSV_Handler(void) {
    MRS r0, psp
    BX  lr
}
"#;
    fs::write(root.join("firmware/Core/Startup/startup.S"), asm_src).unwrap();
    fs::write(root.join("firmware/STM32F407VG_FLASH.ld"), ld_src).unwrap();
    fs::write(root.join("firmware/Core/Src/foc_core.c"), c_src).unwrap();

    let abi = AbiSpec::default();
    let defines = HashMap::new();

    // 1. `_estack` in C (`extern uint32_t _estack;`) defers to Linker Script and evaluates `ORIGIN(RAM)+LENGTH(RAM)`
    let estack_loc = find_symbol_in_project(root, None, "_estack", Some(c_src), "c")
        .expect("should resolve _estack to .ld");
    assert_eq!(estack_loc.rel_path, "firmware/STM32F407VG_FLASH.ld");
    let estack_peek = build_symbol_peek_info(
        "_estack",
        Some(&estack_loc),
        None,
        None,
        &abi,
        &defines,
        root,
        None,
        Some(c_src),
    )
    .expect("should build _estack peek");
    assert_eq!(estack_peek.numeric_value, Some(0x2002_0000));
    assert_eq!(estack_peek.scope_label.as_deref(), Some("STM32F407VG_FLASH.ld"));
    assert_eq!(estack_peek.meta_right.as_deref(), Some("linker"));
    assert_eq!(estack_peek.doc_comment.as_deref(), Some("主栈顶"));

    // 2. `RAM` MEMORY region resolves with origin address + `MEMORY · 128K`
    let ram_loc = find_symbol_in_project(root, None, "RAM", Some(ld_src), "ld")
        .expect("should resolve RAM region");
    assert_eq!(ram_loc.kind, "region");
    let ram_peek = build_symbol_peek_info(
        "RAM",
        Some(&ram_loc),
        None,
        None,
        &abi,
        &defines,
        root,
        None,
        Some(ld_src),
    )
    .unwrap();
    assert_eq!(ram_peek.numeric_value, Some(0x2000_0000));
    assert_eq!(ram_peek.meta_right.as_deref(), Some("MEMORY · 128K"));

    // 3. `Reset_Handler` from `.ld` resolves to `.S` as function with doc comment
    let reset_loc = find_symbol_in_project(root, None, "Reset_Handler", Some(ld_src), "ld")
        .expect("should resolve Reset_Handler");
    assert_eq!(reset_loc.rel_path, "firmware/Core/Startup/startup.S");
    assert_eq!(reset_loc.kind, "function");
    let reset_peek = build_symbol_peek_info(
        "Reset_Handler",
        Some(&reset_loc),
        None,
        None,
        &abi,
        &defines,
        root,
        None,
        Some(ld_src),
    )
    .unwrap();
    assert_eq!(reset_peek.kind, "fn");
    assert_eq!(reset_peek.meta_right.as_deref(), Some("asm"));
    assert_eq!(reset_peek.doc_comment.as_deref(), Some("复位入口"));

    // 4. Data label `g_pfnVectors`, `.equ` constant `SCB_CPACR_ADDR`, Keil `SysTick_Handler PROC`, Keil C `__asm` fn
    let vec_loc = find_symbol_in_project(root, None, "g_pfnVectors", None, "asm").unwrap();
    assert_eq!(vec_loc.kind, "variable");

    let equ_loc = find_symbol_in_project(root, None, "SCB_CPACR_ADDR", None, "asm").unwrap();
    let equ_peek = build_symbol_peek_info(
        "SCB_CPACR_ADDR",
        Some(&equ_loc),
        None,
        None,
        &abi,
        &defines,
        root,
        None,
        None,
    )
    .unwrap();
    assert_eq!(equ_peek.numeric_value, Some(0xE000_ED88));
    assert_eq!(equ_peek.doc_comment.as_deref(), Some("FPU CPACR"));

    let proc_loc = find_symbol_in_project(root, None, "SysTick_Handler", None, "asm").unwrap();
    assert_eq!(proc_loc.kind, "function");
    assert!(proc_loc.end_line > proc_loc.start_line);

    let pendsv_loc = find_symbol_in_project(root, None, "PendSV_Handler", Some(c_src), "c")
        .expect("should index Keil __asm function");
    assert_eq!(pendsv_loc.kind, "function");
    assert_eq!(pendsv_loc.rel_path, "firmware/Core/Src/foc_core.c");

    // 5. `extract_symbol_source` supports ASM & LD anchors + `list_project_symbols` enumerates all 3 languages
    let (s, e, snip) = extract_symbol_source("asm", asm_src, "Reset_Handler").unwrap();
    assert!(e > s && snip.contains("Reset_Handler:") && snip.contains(".size Reset_Handler"));
    let (_, _, ld_snip) = extract_symbol_source("ld", ld_src, "_estack").unwrap();
    assert!(ld_snip.contains("ORIGIN(RAM)"));

    let summary_names: Vec<String> = list_project_symbols(root, None, 100)
        .into_iter()
        .map(|x| x.name)
        .collect();
    assert!(summary_names.contains(&"Reset_Handler".to_string()));
    assert!(summary_names.contains(&"_estack".to_string()));
    assert!(summary_names.contains(&"PendSV_Handler".to_string()));
}

#[test]
fn resolves_file_local_asm_labels_snippet_language_and_sysinc_stdint() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    fs::create_dir_all(root.join("firmware/Core/Startup")).unwrap();
    fs::create_dir_all(root.join(".emde/cache/sysinc")).unwrap();
    fs::write(
        root.join(".emde/cache/sysinc/stdint.h"),
        "typedef unsigned int uint32_t;\n",
    )
    .unwrap();

    let startup_a = r#"Reset_Handler:
    bge .Lenter_main
.Lenter_main: /* 进入主入口 */
    bl  main
    b   .
"#;
    let startup_b = r#"Other_Handler:
.Lenter_main:
    bx lr
"#;
    fs::write(root.join("firmware/Core/Startup/startup_a.S"), startup_a).unwrap();
    fs::write(root.join("firmware/Core/Startup/startup_b.S"), startup_b).unwrap();

    let abi = AbiSpec::default();
    let defines = HashMap::new();

    // 1. `.Lenter_main` resolves strictly inside its own anchored `.S` file (never leaks into project symbol list)
    let local_loc = find_symbol_in_project_at(
        root,
        None,
        ".Lenter_main",
        Some(startup_a),
        "asm",
        Some(2),
        Some(9),
        Some("firmware/Core/Startup/startup_a.S"),
        Some(1),
    )
    .expect("should resolve file-local .Lenter_main");
    assert_eq!(local_loc.rel_path, "firmware/Core/Startup/startup_a.S");
    assert_eq!(local_loc.kind, "label");
    assert_eq!(local_loc.start_line, 3);
    let local_peek = build_symbol_peek_info(
        ".Lenter_main",
        Some(&local_loc),
        None,
        None,
        &abi,
        &defines,
        root,
        None,
        Some(startup_a),
    )
    .expect("should build .Lenter_main peek");
    assert_eq!(local_peek.kind, "fn");
    assert_eq!(local_peek.meta_right.as_deref(), Some("local"));
    assert_eq!(local_peek.doc_comment.as_deref(), Some("进入主入口"));

    // `.L*` labels must NEVER pollute global Ctrl+K symbol list
    let listed: Vec<String> = list_project_symbols(root, None, 100)
        .into_iter()
        .map(|s| s.name)
        .collect();
    assert!(!listed.iter().any(|n| n.starts_with(".L")));

    // 2. Unanchored inline ASM snippet preserves `language: Some("asm")` and produces ASM peek
    let inline_asm = "SysTick_Handler PROC\n    EXPORT SysTick_Handler\n    ENDP\n";
    let snip_loc = find_symbol_in_project(root, None, "SysTick_Handler", Some(inline_asm), "asm")
        .expect("should resolve inline ASM symbol");
    assert_eq!(snip_loc.rel_path, "当前代码块");
    assert_eq!(snip_loc.language.as_deref(), Some("asm"));
    let snip_peek = build_symbol_peek_info(
        "SysTick_Handler",
        Some(&snip_loc),
        None,
        None,
        &abi,
        &defines,
        root,
        None,
        Some(inline_asm),
    )
    .expect("should build inline ASM peek");
    assert_eq!(snip_peek.kind, "fn");
    assert_eq!(snip_peek.meta_right.as_deref(), Some("asm"));

    // 3. `uint32_t` resolves cleanly via configured `system_include_dirs` (Route B unified search),
    //    displaying friendly `sysinc/stdint.h` and preferring real toolchain headers when present.
    let c_snip = "static inline uint32_t foo(void) {\n    uint32_t x = 0U;\n    return x;\n}\n";
    let sysinc_dir = root
        .join(".emde/cache/sysinc")
        .to_string_lossy()
        .replace('\\', "/");
    let u32_loc = find_symbol_in_project_with_dirs(
        root,
        None,
        "uint32_t",
        Some(c_snip),
        "c",
        None,
        None,
        None,
        None,
        &[],
        std::slice::from_ref(&sysinc_dir),
    )
    .expect("should resolve uint32_t via configured system_include_dirs");
    assert_eq!(u32_loc.rel_path, "sysinc/stdint.h");
    assert_eq!(u32_loc.kind, "typedef");

    // External toolchain header directory precedes sysinc shim and displays cleanly as `toolchain/stdint.h`
    let tc_tmp = tempfile::tempdir().unwrap();
    fs::write(tc_tmp.path().join("stdint.h"), "typedef unsigned int uint32_t;\n").unwrap();
    let tc_dir = tc_tmp.path().to_string_lossy().replace('\\', "/");
    let tc_loc = find_symbol_in_project_with_dirs(
        root,
        None,
        "uint32_t",
        Some(c_snip),
        "c",
        None,
        None,
        None,
        None,
        &[],
        &[tc_dir, sysinc_dir],
    )
    .expect("should prefer real toolchain header over sysinc shim");
    assert_eq!(tc_loc.rel_path, "toolchain/stdint.h");
}

#[test]
fn lists_symbols_inside_header_guards_and_extern_c_blocks() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::write(
        root.join("driver.h"),
        r#"#ifndef DRIVER_H
#define DRIVER_H

#define DRV_MAX_CH 4U

typedef struct {
    unsigned int baud;
} DrvCfg_t;

extern unsigned int g_drv_ready;
unsigned char *DRV_ProtoOnly(void);

static inline void DRV_Init(DrvCfg_t *cfg) {
    (void)cfg;
}

#endif /* DRIVER_H */
"#,
    )
    .unwrap();

    let listed: Vec<String> = list_project_symbols(root, None, 100)
        .into_iter()
        .map(|s| s.name)
        .collect();
    assert!(listed.contains(&"DRV_MAX_CH".to_string()), "got {listed:?}");
    assert!(listed.contains(&"DrvCfg_t".to_string()), "got {listed:?}");
    assert!(listed.contains(&"g_drv_ready".to_string()), "got {listed:?}");
    assert!(listed.contains(&"DRV_Init".to_string()), "got {listed:?}");
    assert!(
        !listed.contains(&"DRV_ProtoOnly".to_string()),
        "pointer-returning prototype must not be indexed as a variable: {listed:?}"
    );
}

#[test]
fn typed_symbol_origin_ast_hidden_typedefs_in_comment_and_utf16_cjk_columns() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::write(
        root.join("motor.h"),
        r#"typedef struct {
    // In milliseconds (ms)
    uint32_t timeout_ms;
    uint16_t vbus_mv;
} MotorState_t;

typedef uint32_t Tick_t; /* 1 * 1000 */
typedef MotorState_t *MotorHandle_t;
typedef void (*IrqCallback_t)(uint32_t status);
"#,
    )
    .unwrap();

    // 1. UTF-16 column after Chinese inline comment on the same line must resolve exact struct field
    let c_code = "void step(MotorState_t *motor) {\n    /* 电机母线电压 */ uint16_t v = motor->vbus_mv;\n    (void)v;\n}\n";
    let line2 = c_code.lines().nth(1).unwrap();
    let byte_pos = line2.find("vbus_mv").unwrap();
    let utf16_col_1based = line2[..byte_pos].encode_utf16().count() + 1;

    let field_loc = find_symbol_in_project_at(
        root,
        None,
        "vbus_mv",
        Some(c_code),
        "c",
        Some(2),
        Some(utf16_col_1based),
        None,
        None,
    )
    .expect("UTF-16 column after CJK comment must resolve struct field");
    assert_eq!(field_loc.name, "MotorState_t.vbus_mv");
    assert_eq!(
        field_loc.origin,
        SymbolOrigin::WorkspaceFile {
            rel_path: "motor.h".to_string()
        }
    );

    // 2. `// In milliseconds (ms)` doc comment must NOT be dropped by generic clean_comment_line
    let timeout_loc = find_symbol_in_project_at(
        root,
        None,
        "timeout_ms",
        None,
        "c",
        None,
        None,
        None,
        None,
    )
    .expect("timeout_ms field should resolve");
    let abi = AbiSpec::default();
    let defines = HashMap::new();
    let timeout_peek = build_symbol_peek_info(
        "timeout_ms",
        Some(&timeout_loc),
        None,
        None,
        &abi,
        &defines,
        root,
        None,
        None,
    )
    .expect("should build peek for timeout_ms");
    assert_eq!(
        timeout_peek.doc_comment.as_deref(),
        Some("In milliseconds (ms)")
    );

    // 3. AST hidden pointer typedefs ignore `/* 1 * 1000 */` comments, while resolving pointers & fn pointers
    let hidden = extract_hidden_pointer_typedefs_from_str(
        &fs::read_to_string(root.join("motor.h")).unwrap(),
    );
    assert!(
        !hidden.contains_key("Tick_t"),
        "comment `*` must never register Tick_t as hidden pointer: {hidden:?}"
    );
    assert_eq!(
        hidden.get("MotorHandle_t").map(String::as_str),
        Some("MotorState_t *")
    );
    assert!(
        hidden
            .get("IrqCallback_t")
            .is_some_and(|s| s.contains("(*)") && s.contains("uint32_t")),
        "function pointer typedef should resolve cleanly: {hidden:?}"
    );
}
