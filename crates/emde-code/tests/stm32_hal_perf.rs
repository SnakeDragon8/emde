use emde_code::cache::{get_or_load_file, with_exclude_dirs, with_validation_scope};
use emde_code::layout::AbiSpec;
use emde_code::macros::{
    collect_defines_for_scope, collect_project_defines_shared, evaluate_macro, MacroLookup,
};
use emde_code::project::ProjectCompileInfo;
use emde_code::resolver::{analyze_semantics, resolve_symbol, AnalysisScope, ResolveSymbolInput};
use std::fs;
use std::sync::Arc;
use std::time::Instant;

/// Regression & performance suite modeled on a real STM32G431 HAL firmware workspace:
/// - 20,000 `#define` macros in `Drivers/CMSIS/Device/ST/STM32G4xx/Include/stm32g431xx.h`
/// - 25 heavy HAL `.c` driver files calling `HAL_GetTick()` and returning `HAL_OK`
/// - User firmware under `User/` (alphabetically AFTER `Drivers/`)
/// - Excluded DSP tree under `Drivers/CMSIS/DSP/`
#[test]
fn stm32_hal_20k_macros_zero_copy_and_selective_ast_indexing() {
    let base = std::env::temp_dir().join(format!(
        "emde_stm32_hal_perf_{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&base);

    let cmsis_inc = base.join("Drivers/CMSIS/Device/ST/STM32G4xx/Include");
    let cmsis_dsp = base.join("Drivers/CMSIS/DSP");
    let hal_inc = base.join("Drivers/STM32G4xx_HAL_Driver/Inc");
    let hal_src = base.join("Drivers/STM32G4xx_HAL_Driver/Src");
    let user_dir = base.join("User");
    for d in [&cmsis_inc, &cmsis_dsp, &hal_inc, &hal_src, &user_dir] {
        fs::create_dir_all(d).unwrap();
    }

    // 1. Giant 20,000-macro CMSIS device header (mirrors stm32g431xx.h)
    let mut reg_hdr = String::with_capacity(20_000 * 44);
    reg_hdr.push_str("#ifndef __STM32G431xx_H\n#define __STM32G431xx_H\n");
    for i in 0..20_000usize {
        reg_hdr.push_str(&format!(
            "#define STM32_REG_{i:05} (0x40000000UL + 0x{i:X}U)\n"
        ));
    }
    reg_hdr.push_str("#endif\n");
    let reg_hdr_path = cmsis_inc.join("stm32g431xx.h");
    fs::write(&reg_hdr_path, &reg_hdr).unwrap();

    // 2. HAL common enum + HAL core tick implementation + TIM struct header
    let hal_def_path = hal_inc.join("stm32g4xx_hal_def.h");
    fs::write(
        &hal_def_path,
        r#"#ifndef __STM32G4xx_HAL_DEF_H
#define __STM32G4xx_HAL_DEF_H
typedef enum {
  HAL_OK       = 0x00U,
  HAL_ERROR    = 0x01U,
  HAL_BUSY     = 0x02U,
  HAL_TIMEOUT  = 0x03U
} HAL_StatusTypeDef;
#endif
"#,
    )
    .unwrap();

    let hal_tim_h_path = hal_inc.join("stm32g4xx_hal_tim.h");
    fs::write(
        &hal_tim_h_path,
        r#"#ifndef __STM32G4xx_HAL_TIM_H
#define __STM32G4xx_HAL_TIM_H
#include <stdint.h>
typedef struct {
  uint32_t Instance;
  uint32_t Period;
  uint16_t Prescaler;
} TIM_HandleTypeDef;
HAL_StatusTypeDef HAL_TIM_Base_Start_IT(TIM_HandleTypeDef *htim);
#endif
"#,
    )
    .unwrap();

    let hal_core_c_path = hal_src.join("stm32g4xx_hal.c");
    fs::write(
        &hal_core_c_path,
        r#"#include <stdint.h>
#include "stm32g4xx_hal_def.h"
static volatile uint32_t uwTick = 0U;
__weak uint32_t HAL_GetTick(void) {
  return uwTick;
}
"#,
    )
    .unwrap();

    // 3. 25 heavy HAL `.c` driver files that ALL call `HAL_GetTick()`, return `HAL_OK`, and use `TIM_HandleTypeDef`
    let mut heavy_driver_paths = Vec::new();
    for idx in 0..25usize {
        let mut src = String::with_capacity(12_000);
        src.push_str("#include <stdint.h>\n#include \"stm32g4xx_hal_def.h\"\n#include \"stm32g4xx_hal_tim.h\"\n");
        src.push_str(&format!(
            "typedef enum {{ DRV_{idx}_IDLE = 0, DRV_{idx}_RUN = 1 }} Drv{idx}State_t;\n"
        ));
        src.push_str(&format!(
            "typedef struct {{ uint32_t reg; uint32_t flags; }} Drv{idx}Ctx_t;\n"
        ));
        for f in 0..40usize {
            src.push_str(&format!(
                r#"/* Driver {idx} helper {f}: waits using HAL_GetTick and returns HAL_OK */
HAL_StatusTypeDef HAL_Drv{idx:02}_Op{f:02}(TIM_HandleTypeDef *htim, uint32_t timeout) {{
  uint32_t tickstart = HAL_GetTick();
  while ((HAL_GetTick() - tickstart) < timeout) {{
    if (htim->Period == 0U) {{
      return HAL_ERROR;
    }}
  }}
  return HAL_OK;
}}
"#
            ));
        }
        // Alphabetically BEFORE `stm32g4xx_hal.c` (`hal_a_00.c` .. `hal_a_24.c`) to stress worst-case ordering!
        let p = hal_src.join(format!("stm32g4xx_hal_a_{idx:02}.c"));
        fs::write(&p, &src).unwrap();
        heavy_driver_paths.push(p);
    }

    // 4. Excluded third-party DSP file
    fs::write(
        cmsis_dsp.join("dsp_ignored.c"),
        "#define DSP_EXCLUDED_MACRO 0xBEEF\nvoid DSP_IgnoredFunc(void) {}\n",
    )
    .unwrap();

    // 5. User firmware directory alphabetically AFTER `Drivers/`
    let user_c_path = user_dir.join("app_led.c");
    fs::write(
        &user_c_path,
        r#"#include <stdint.h>
#define USER_LED_MASK (1U << 5)
void UserLed_Toggle(void) {
  volatile uint32_t tick = HAL_GetTick();
  (void)tick;
}
"#,
    )
    .unwrap();

    let abi = AbiSpec::default();
    let compile_info = ProjectCompileInfo {
        exclude_dirs: vec!["Drivers/CMSIS/DSP".to_string()],
        virtual_default_headers: Some(false),
        ..Default::default()
    };
    let scope = AnalysisScope::Workspace {
        workspace_root: &base,
        project_root: None,
        compile_info: &compile_info,
        clangd: None,
    };

    let peer_code = "#define DELAY_TIME 500\n#define PEER_MASK (1U << 3)\n";
    let snippet = r#"#define LOCAL_STEP 10
void loop_step(TIM_HandleTypeDef *htim) {
  uint32_t t = HAL_GetTick();
  uint32_t r = STM32_REG_19999;
  if (t > DELAY_TIME && r != 0U) {
    UserLed_Toggle();
  }
}
"#;

    // Warm project defines cache once
    let base_defines = with_exclude_dirs(&compile_info.exclude_dirs, || {
        collect_project_defines_shared(&base, None, &[], None)
    });
    assert!(
        base_defines.len() >= 20_000,
        "expected >= 20,000 macros, got {}",
        base_defines.len()
    );
    // Excluded DSP directory macro must NOT enter base_defines
    assert!(
        !base_defines.contains_key("DSP_EXCLUDED_MACRO"),
        "excludeDirs must prevent Drivers/CMSIS/DSP macros from being indexed"
    );

    // Proof 1: Zero-copy MacroScope shares exact Arc<HashMap> even with peer_code + current_code + file exclusion!
    let layered = with_exclude_dirs(&compile_info.exclude_dirs, || {
        collect_defines_for_scope(Some(&base), None, &[], Some(peer_code), Some(snippet))
    });
    assert!(
        Arc::ptr_eq(layered.base_arc(), &base_defines),
        "MacroScope must reuse cached 20k-macro Arc without cloning"
    );
    assert_eq!(layered.overlay_len(), 3);
    assert_eq!(
        evaluate_macro("DELAY_TIME", &layered).and_then(|m| m.numeric_value),
        Some(500)
    );
    assert_eq!(
        evaluate_macro("STM32_REG_19999", &layered).and_then(|m| m.numeric_value),
        Some(0x4000_0000 + 19_999)
    );
    let excluded = layered.clone().with_excluded_file("User/app_led.c");
    assert!(Arc::ptr_eq(excluded.base_arc(), &base_defines));
    assert!(excluded.get_macro("USER_LED_MASK").is_none());
    assert!(excluded.get_macro("STM32_REG_19999").is_some());

    // Proof 2: Selective AST indexing & O(1) macro lookup + throughput benchmark
    let t0 = Instant::now();
    with_validation_scope(|| {
        // 2a. Lookup CMSIS macro -> O(1) direct location, ZERO Tree-sitter parses of 20k-line header or 25 HAL .c files
        let reg_res = resolve_symbol(ResolveSymbolInput {
            scope,
            symbol_name: "STM32_REG_19999",
            code: snippet,
            peer_code: Some(peer_code),
            language: "c",
            rel_path: None,
            line: Some(4),
            col: Some(18),
            anchor_src: None,
            anchor_start_line: None,
            abi: &abi,
            include_context_lines: true,
        });
        assert_eq!(
            reg_res.macro_eval.as_ref().and_then(|m| m.numeric_value),
            Some(0x4000_0000 + 19_999)
        );
        assert!(
            reg_res
                .definition
                .as_ref()
                .is_some_and(|d| d.rel_path.ends_with("stm32g431xx.h")),
            "expected stm32g431xx.h definition, got {:?}",
            reg_res.definition.as_ref().map(|d| &d.rel_path)
        );

        // 2b. Lookup HAL_GetTick -> resolves to stm32g4xx_hal.c WITHOUT parsing any of the 25 HAL call-site .c drivers
        let tick_res = resolve_symbol(ResolveSymbolInput {
            scope,
            symbol_name: "HAL_GetTick",
            code: snippet,
            peer_code: Some(peer_code),
            language: "c",
            rel_path: None,
            line: Some(3),
            col: Some(18),
            anchor_src: None,
            anchor_start_line: None,
            abi: &abi,
            include_context_lines: true,
        });
        assert!(
            tick_res
                .definition
                .as_ref()
                .is_some_and(|d| d.rel_path.ends_with("stm32g4xx_hal.c") && d.kind == "function"),
            "expected stm32g4xx_hal.c function, got {:?}",
            tick_res.definition.as_ref().map(|d| (&d.rel_path, &d.kind))
        );

        // 2c. Lookup HAL_OK enum -> resolves to stm32g4xx_hal_def.h WITHOUT parsing 25 HAL .c drivers
        let ok_res = resolve_symbol(ResolveSymbolInput {
            scope,
            symbol_name: "HAL_OK",
            code: "HAL_StatusTypeDef s = HAL_OK;",
            peer_code: Some(peer_code),
            language: "c",
            rel_path: None,
            line: Some(1),
            col: Some(24),
            anchor_src: None,
            anchor_start_line: None,
            abi: &abi,
            include_context_lines: true,
        });
        assert_eq!(ok_res.macro_eval.as_ref().and_then(|m| m.numeric_value), Some(0));
        assert!(ok_res
            .definition
            .as_ref()
            .is_some_and(|d| d.rel_path.ends_with("stm32g4xx_hal_def.h")));

        // 2d. Lookup UserLed_Toggle (in User/, alphabetically after Drivers/) -> hits user code first
        let user_res = resolve_symbol(ResolveSymbolInput {
            scope,
            symbol_name: "UserLed_Toggle",
            code: snippet,
            peer_code: Some(peer_code),
            language: "c",
            rel_path: None,
            line: Some(6),
            col: Some(6),
            anchor_src: None,
            anchor_start_line: None,
            abi: &abi,
            include_context_lines: true,
        });
        assert!(user_res
            .definition
            .as_ref()
            .is_some_and(|d| d.rel_path == "User/app_led.c"));

        // 2e. Excluded directory function is skipped cleanly
        let dsp_res = resolve_symbol(ResolveSymbolInput {
            scope,
            symbol_name: "DSP_IgnoredFunc",
            code: "void f(void) { DSP_IgnoredFunc(); }",
            peer_code: None,
            language: "c",
            rel_path: None,
            line: Some(1),
            col: Some(18),
            anchor_src: None,
            anchor_start_line: None,
            abi: &abi,
            include_context_lines: true,
        });
        assert!(dsp_res.definition.is_none());

        // 2f. 100 repeated zero-copy semantic & hover passes must stay lightning-fast
        for _ in 0..100 {
            let sem = analyze_semantics(scope, snippet, Some(peer_code), "c", None, &abi, false);
            assert!(sem.inactive_regions.is_empty());
            let r = resolve_symbol(ResolveSymbolInput {
                scope,
                symbol_name: "STM32_REG_19999",
                code: snippet,
                peer_code: Some(peer_code),
                language: "c",
                rel_path: None,
                line: Some(4),
                col: Some(18),
                anchor_src: None,
                anchor_start_line: None,
                abi: &abi,
                include_context_lines: false,
            });
            assert_eq!(
                r.macro_eval.as_ref().and_then(|m| m.numeric_value),
                Some(0x4000_0000 + 19_999)
            );
        }
    });
    let elapsed_ms = t0.elapsed().as_millis();
    println!("STM32 HAL 20k-macro 100x hot-path elapsed: {elapsed_ms} ms");

    // Verify the 25 call-site-only HAL `.c` files & 20k-line `stm32g431xx.h` were NEVER parsed by Tree-sitter!
    assert!(
        !get_or_load_file(&reg_hdr_path)
            .expect("cached reg header")
            .is_ast_indexed(),
        "20k-line stm32g431xx.h should NOT need full Tree-sitter AST parse for #define lookup"
    );
    let parsed_heavy_drivers = heavy_driver_paths
        .iter()
        .filter(|p| get_or_load_file(p).is_some_and(|cf| cf.is_ast_indexed()))
        .count();
    assert_eq!(
        parsed_heavy_drivers, 0,
        "call-site-only HAL .c drivers must NOT be Tree-sitter parsed when looking up HAL_GetTick / HAL_OK / macros"
    );
    assert!(
        get_or_load_file(&hal_core_c_path)
            .expect("cached hal core")
            .is_ast_indexed(),
        "defining file stm32g4xx_hal.c must be AST-verified"
    );
    // Spot-check that `elapsed_ms` is fast even in unoptimized debug test builds
    assert!(
        elapsed_ms < 2500,
        "100x hot-path over 20k-macro STM32 HAL project took {elapsed_ms} ms (expected < 2500 ms)"
    );

    let _ = fs::remove_dir_all(&base);
}

/// Batch 1 P0 regressions:
/// - R1: hovering non-struct typedef (`HAL_StatusTypeDef`) and non-pointer vars skips project AST parse storms
/// - R3: surgical `invalidate_paths` evicts ONLY the modified file and preserves untouched ASTs + defines cache
/// - R4: `list_project_symbols` breaks at `limit`; `lookup_struct_field` prioritizes target struct without full scan
/// - R5: `include_context_lines: false` returns empty `context_lines` while keeping full `peek` metadata
/// - R6: `analyze_semantics` short-circuits plain C snippets without `#if`/`struct`/`union`
#[test]
fn batch1_p0_hover_invalidation_and_early_exit_regressions() {
    let base = std::env::temp_dir().join(format!(
        "emde_batch1_p0_perf_{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&base);

    let hal_inc = base.join("Drivers/HAL/Inc");
    let hal_src = base.join("Drivers/HAL/Src");
    let user_dir = base.join("User");
    for d in [&hal_inc, &hal_src, &user_dir] {
        fs::create_dir_all(d).unwrap();
    }

    let hal_def = hal_inc.join("hal_def.h");
    fs::write(
        &hal_def,
        r#"/* HAL status code */
typedef enum {
  HAL_OK = 0U,
  HAL_ERR = 1U
} HAL_StatusTypeDef;
typedef struct {
  uint32_t Period;
  uint16_t Prescaler;
} TIM_HandleTypeDef;
"#,
    )
    .unwrap();

    let mut driver_paths = Vec::new();
    for i in 0..20usize {
        let p = hal_src.join(format!("hal_drv_{i:02}.c"));
        fs::write(
            &p,
            format!(
                r#"#include "hal_def.h"
typedef struct {{ uint32_t dummy_{i}; }} DrvDummy{i}_t;
HAL_StatusTypeDef Drv{i}_Run(TIM_HandleTypeDef *htim) {{
  HAL_StatusTypeDef st = HAL_OK;
  if (htim->Period == 0U) return HAL_ERR;
  return st;
}}
"#
            ),
        )
        .unwrap();
        driver_paths.push(p);
    }

    let user_c = user_dir.join("app_main.c");
    fs::write(
        &user_c,
        r#"#include "hal_def.h"
/* User application entrypoint */
void App_Step(TIM_HandleTypeDef *htim) {
  HAL_StatusTypeDef s = HAL_OK;
  uint32_t p = htim->Period;
  (void)s;
  (void)p;
}
"#,
    )
    .unwrap();

    let abi = AbiSpec::default();
    let compile_info = ProjectCompileInfo::default();
    let scope = AnalysisScope::Workspace {
        workspace_root: &base,
        project_root: None,
        compile_info: &compile_info,
        clangd: None,
    };

    // 1. R5: Hover with `include_context_lines: false` returns empty context_lines but full peek!
    let hover_res = resolve_symbol(ResolveSymbolInput {
        scope,
        symbol_name: "App_Step",
        code: "void caller(void) { App_Step(0); }",
        peer_code: None,
        language: "c",
        rel_path: None,
        line: Some(1),
        col: Some(22),
        anchor_src: None,
        anchor_start_line: None,
        abi: &abi,
        include_context_lines: false,
    });
    let hover_def = hover_res.definition.as_ref().expect("App_Step definition");
    assert!(
        hover_def.context_lines.is_empty(),
        "hover lookup must omit context_lines when include_context_lines == false"
    );
    assert_eq!(
        hover_res.peek.as_ref().and_then(|p| p.doc_comment.as_deref()),
        Some("User application entrypoint")
    );

    // 2. R4: `lookup_struct_field` (`htim->Period`) resolves to `hal_def.h` without parsing 20 `.c` drivers!
    let field_code = "void f(TIM_HandleTypeDef *htim) { uint32_t x = htim->Period; }";
    let field_res = resolve_symbol(ResolveSymbolInput {
        scope,
        symbol_name: "Period",
        code: field_code,
        peer_code: None,
        language: "c",
        rel_path: None,
        line: Some(1),
        col: Some(55),
        anchor_src: None,
        anchor_start_line: None,
        abi: &abi,
        include_context_lines: false,
    });
    assert_eq!(
        field_res.definition.as_ref().map(|d| d.name.as_str()),
        Some("TIM_HandleTypeDef.Period")
    );
    assert_eq!(
        field_res.peek.as_ref().and_then(|p| p.meta_right.as_deref()),
        Some("+0x00")
    );

    // 3. R1: Non-struct typedef clangd hover MUST NOT scan 20 HAL `.c` files for struct layout
    let defines = collect_defines_for_scope(Some(&base), None, &[], None, None);
    let typedef_peek = emde_code::symbols::build_symbol_peek_info_in_scope(
        "HAL_StatusTypeDef",
        None,
        None,
        Some("### type-alias `HAL_StatusTypeDef`\n\nType: `enum HAL_StatusTypeDef`\n\n```cpp\ntypedef enum { ... } HAL_StatusTypeDef\n```"),
        &abi,
        &defines,
        Some(&base),
        None,
        None,
        None,
    );
    assert_eq!(typedef_peek.as_ref().map(|p| p.kind.as_str()), Some("typedef"));

    let parsed_drivers = driver_paths
        .iter()
        .filter(|p| get_or_load_file(p).is_some_and(|cf| cf.is_ast_indexed()))
        .count();
    assert_eq!(
        parsed_drivers, 0,
        "hovering non-struct typedef & struct field must NOT trigger AST parse storm across 20 HAL .c drivers"
    );

    // 4. R4: `list_project_symbols` with small `limit` stops early without AST-indexing all 20 drivers
    let listed = emde_code::symbols::list_project_symbols(&base, None, 2);
    assert_eq!(listed.len(), 2);
    let parsed_after_list = driver_paths
        .iter()
        .filter(|p| get_or_load_file(p).is_some_and(|cf| cf.is_ast_indexed()))
        .count();
    assert!(
        parsed_after_list <= 2,
        "list_project_symbols(limit=2) should stop early instead of parsing all 20 drivers (parsed {parsed_after_list})"
    );

    // 5. R3: `invalidate_paths` evicts ONLY `user_c` while preserving `hal_def` Arc & AST index
    let hal_def_before = get_or_load_file(&hal_def).expect("cached hal_def");
    assert!(hal_def_before.is_ast_indexed());
    let user_c_before = get_or_load_file(&user_c).expect("cached user_c");
    emde_code::cache::invalidate_paths(std::slice::from_ref(&user_c));
    let hal_def_after = get_or_load_file(&hal_def).expect("hal_def still cached");
    assert!(
        Arc::ptr_eq(&hal_def_before, &hal_def_after),
        "surgical invalidate_paths must keep untouched sibling CachedFile Arc intact"
    );
    assert!(hal_def_after.is_ast_indexed());
    let user_c_after = get_or_load_file(&user_c).expect("reloaded user_c");
    assert!(
        !Arc::ptr_eq(&user_c_before, &user_c_after),
        "surgical invalidate_paths must reload the modified file"
    );

    // 6. R6: `analyze_semantics` short-circuits plain C snippets without `#if`/`struct`/`union`
    let plain_sem = analyze_semantics(
        scope,
        "int add(int a, int b) { return a + b; }",
        None,
        "c",
        None,
        &abi,
        false,
    );
    assert!(plain_sem.inactive_regions.is_empty());
    assert!(plain_sem.struct_layouts.is_empty());

    let _ = fs::remove_dir_all(&base);
}
