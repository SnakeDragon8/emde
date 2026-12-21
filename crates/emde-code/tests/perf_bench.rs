use emde_code::fold::get_code_folds;
use emde_code::highlight::{analyze_code_syntax, highlight_code};
use emde_code::layout::{compute_struct_layouts, AbiSpec};
use emde_code::macros::{
    collect_project_defines, evaluate_enum_constant, evaluate_macro, find_inactive_regions,
};
use emde_code::references::find_references;
use emde_code::symbols::{find_symbol_in_project_at, list_project_symbols};
use std::fs;
use std::time::Instant;
use tempfile::tempdir;

fn build_realistic_firmware_fixture() -> (tempfile::TempDir, String, String) {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let inc = root.join("firmware/Core/Inc");
    let src = root.join("firmware/Core/Src");
    fs::create_dir_all(&inc).unwrap();
    fs::create_dir_all(&src).unwrap();

    // Generate 60 headers + 60 C sources (120 firmware files total)
    for i in 0..60 {
        let header = format!(
            r#"#ifndef MOD_{i:03}_H
#define MOD_{i:03}_H
#include <stdint.h>

#define MOD_{i:03}_BASE_ADDR   (0x40000000U + ({i}U * 0x400U))
#define MOD_{i:03}_CR1_EN      (1U << 0)
#define MOD_{i:03}_CR1_MODE    (0x3U << 4)
#define MOD_{i:03}_LIMIT_MV    (24000U + ({i}U * 10U))
#define MOD_{i:03}_CLAMP(x, lo, hi) (((x) < (lo)) ? (lo) : (((x) > (hi)) ? (hi) : (x)))

typedef enum {{
    MOD_{i:03}_STATE_IDLE = 0,
    MOD_{i:03}_STATE_RUN = 1,
    MOD_{i:03}_STATE_FAULT = (1U << 4),
    MOD_{i:03}_STATE_LAST
}} Mod{i:03}State_t;

typedef struct {{
    uint32_t ctrl_reg;
    uint16_t status_flags;
    uint8_t  channel_id;
    uint8_t  retry_cnt;
    uint32_t sample_mv;
}} Mod{i:03}Context_t;

void MOD_{i:03}_Step(Mod{i:03}Context_t *ctx, uint32_t sample_mv);
#endif
"#
        );
        fs::write(inc.join(format!("mod_{i:03}.h")), header).unwrap();

        let source = format!(
            r#"#include "mod_{i:03}.h"

volatile uint32_t g_mod_{i:03}_ticks = 0;

void MOD_{i:03}_Step(Mod{i:03}Context_t *ctx, uint32_t sample_mv) {{
    uint32_t clamped = MOD_{i:03}_CLAMP(sample_mv, 0U, MOD_{i:03}_LIMIT_MV);
    if (ctx->sample_mv > MOD_{i:03}_LIMIT_MV) {{
        ctx->status_flags |= (uint16_t)MOD_{i:03}_STATE_FAULT;
        g_mod_{i:03}_ticks++;
        return;
    }}
    ctx->sample_mv = clamped;
    ctx->ctrl_reg |= MOD_{i:03}_CR1_EN;
}}
"#
        );
        fs::write(src.join(format!("mod_{i:03}.c")), source).unwrap();
    }

    let sample_code = r#"
#include "mod_055.h"

volatile uint32_t g_foc_isr_count = 0;

typedef struct {
    uint32_t vbus_mv;
    int32_t  iq_ref_ma;
    int32_t  iq_ma;
    uint16_t raw_angle;
    uint8_t  mode;
    uint32_t fault_flags;
} MotorState_t;

void FOC_StepCurrentLoop(MotorState_t *motor, uint32_t limit_mv) {
    uint16_t ccr_abc[3] = { 2100U, 2100U, 2100U };
    uint32_t reg_snapshot = 0x000000A1U;
    if (motor->vbus_mv > MOD_055_LIMIT_MV) {
        MOD_055_Step(0, motor->vbus_mv);
        g_foc_isr_count++;
        return;
    }
#ifdef MOD_055_CR1_EN
    int32_t iq_err = motor->iq_ref_ma - motor->iq_ma;
    reg_snapshot |= (uint32_t)ccr_abc[0] + (uint32_t)iq_err;
#else
    reg_snapshot = 0U;
#endif
#if defined(NON_EXISTENT_FEATURE) && (MOD_055_LIMIT_MV > 1000)
    motor->mode = 99U;
#endif
    (void)limit_mv;
    (void)reg_snapshot;
}
"#
    .to_string();

    let non_struct_code = r#"
void FastLoop(uint32_t *out, uint32_t in_val) {
    uint32_t acc = in_val & 0x3FFFU;
    for (uint32_t i = 0; i < 8U; ++i) {
        acc = (acc << 1) ^ 0xA5U;
    }
    *out = acc;
}
"#
    .to_string();

    (dir, sample_code, non_struct_code)
}

#[test]
fn emde_code_hot_path_benchmark_and_correctness() {
    let (dir, sample_code, non_struct_code) = build_realistic_firmware_fixture();
    let root = dir.path();
    let proj = root.join("firmware");
    let cli_defines = vec![("USE_HAL_DRIVER".to_string(), "1".to_string())];

    // Wait 60ms once so steady-state mtime-validated caches represent real on-disk firmware files
    std::thread::sleep(std::time::Duration::from_millis(65));

    // 1. highlight_code x 100
    let t0 = Instant::now();
    let mut span_count = 0usize;
    for _ in 0..100 {
        span_count = highlight_code("c", &sample_code).len();
    }
    let highlight_ms = t0.elapsed().as_secs_f64() * 1000.0;
    assert!(span_count > 40);

    // 2. get_code_folds x 100
    let t0 = Instant::now();
    let mut fold_count = 0usize;
    for _ in 0..100 {
        fold_count = get_code_folds("c", &sample_code).len();
    }
    let fold_ms = t0.elapsed().as_secs_f64() * 1000.0;
    assert!(fold_count >= 2);

    // 2b. analyze_code_syntax (combined single-parse spans + folds) x 100
    let expected_spans = highlight_code("c", &sample_code);
    let expected_folds = get_code_folds("c", &sample_code);
    let t0 = Instant::now();
    let mut combined = analyze_code_syntax("c", &sample_code);
    for _ in 1..100 {
        combined = analyze_code_syntax("c", &sample_code);
    }
    let combined_syntax_ms = t0.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(combined.spans, expected_spans);
    assert_eq!(combined.folds, expected_folds);

    // 3. collect_project_defines x 20 (120 files)
    let t0 = Instant::now();
    let mut defines = collect_project_defines(root, Some(&proj), &cli_defines, Some(&sample_code));
    let defines_cold_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let t1 = Instant::now();
    for _ in 0..20 {
        defines = collect_project_defines(root, Some(&proj), &cli_defines, Some(&sample_code));
    }
    let defines_warm_ms = t1.elapsed().as_secs_f64() * 1000.0;
    let ev = evaluate_macro("MOD_055_LIMIT_MV", &defines).unwrap();
    assert_eq!(ev.numeric_value, Some(24550));

    // 4. evaluate_enum_constant x 20 (10 hits + 10 misses)
    let t0 = Instant::now();
    for _ in 0..10 {
        let hit = evaluate_enum_constant(
            root,
            Some(&proj),
            "MOD_055_STATE_FAULT",
            &defines,
            Some(&sample_code),
        );
        assert_eq!(hit.unwrap().numeric_value, Some(16));
        let miss = evaluate_enum_constant(
            root,
            Some(&proj),
            "FOC_StepCurrentLoop",
            &defines,
            Some(&sample_code),
        );
        assert!(miss.is_none());
    }
    let enum_ms = t0.elapsed().as_secs_f64() * 1000.0;

    // 5. find_inactive_regions x 50
    let t0 = Instant::now();
    let mut inactive_len = 0usize;
    for _ in 0..50 {
        inactive_len = find_inactive_regions(&sample_code, &defines).len();
    }
    let inactive_ms = t0.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(inactive_len, 2);

    // 6. compute_struct_layouts x 50 (25 struct + 25 non-struct)
    let abi = AbiSpec::default();
    let t0 = Instant::now();
    for _ in 0..25 {
        let layouts = compute_struct_layouts(&sample_code, &abi, &defines);
        assert_eq!(layouts.len(), 1);
        assert_eq!(layouts[0].name, "MotorState_t");
        let empty = compute_struct_layouts(&non_struct_code, &abi, &defines);
        assert!(empty.is_empty());
    }
    let layout_ms = t0.elapsed().as_secs_f64() * 1000.0;

    // 7. find_symbol_in_project_at x 20 (function + struct)
    let t0 = Instant::now();
    for _ in 0..10 {
        let fn_loc = find_symbol_in_project_at(
            root,
            Some(&proj),
            "MOD_055_Step",
            Some(&sample_code),
            "c",
            None,
            None,
            None,
            None,
        )
        .unwrap();
        assert_eq!(fn_loc.kind, "function");
        let st_loc = find_symbol_in_project_at(
            root,
            Some(&proj),
            "Mod055Context_t",
            Some(&sample_code),
            "c",
            None,
            None,
            None,
            None,
        )
        .unwrap();
        assert_eq!(st_loc.kind, "struct");
    }
    let symbol_lookup_ms = t0.elapsed().as_secs_f64() * 1000.0;

    // 8. list_project_symbols x 10
    let t0 = Instant::now();
    let mut syms_len = 0usize;
    for _ in 0..10 {
        syms_len = list_project_symbols(root, Some(&proj), 200).len();
    }
    let list_symbols_ms = t0.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(syms_len, 200);

    // 9. find_references x 10
    let t0 = Instant::now();
    let mut ref_len = 0usize;
    for _ in 0..10 {
        ref_len = find_references(root, &proj, "MOD_055_LIMIT_MV", &[]).len();
    }
    let refs_ms = t0.elapsed().as_secs_f64() * 1000.0;
    assert!(ref_len >= 3);

    println!(
        "BENCH_EMDE_CODE highlight_100={:.2}ms fold_100={:.2}ms combined_syntax_100={:.2}ms defines_cold={:.2}ms defines_warm_20={:.2}ms enum_20={:.2}ms inactive_50={:.2}ms layout_50={:.2}ms lookup_20={:.2}ms list_syms_10={:.2}ms refs_10={:.2}ms",
        highlight_ms,
        fold_ms,
        combined_syntax_ms,
        defines_cold_ms,
        defines_warm_ms,
        enum_ms,
        inactive_ms,
        layout_ms,
        symbol_lookup_ms,
        list_symbols_ms,
        refs_ms
    );
}
