use emde_core::anchor::check_document_anchors;
use emde_core::history::{list_snapshots, record_snapshot};
use emde_core::proofread::scan_markdown_proofread_with_anchors;
use emde_core::workspace::WorkspaceConfig;
use std::fs;
use std::time::Instant;
use tempfile::tempdir;

#[test]
fn emde_core_hot_path_benchmark_and_correctness() {
    let dir = tempdir().unwrap();
    let root = dir.path();

    // 1. History snapshot benchmark: 30 existing snapshots of a ~200 KB doc, then 20 record_snapshot + 20 list_snapshots
    let mut large_doc = String::with_capacity(220_000);
    for i in 0..4000 {
        large_doc.push_str(&format!(
            "Line {i:04}: STM32 FOC motor controller telemetry register documentation block.\n"
        ));
    }
    for s in 0..30 {
        let variant = format!("{large_doc}\n<!-- rev {s} -->\n");
        record_snapshot(root, "docs/large.md", &variant, "save").unwrap();
        // Ensure distinct millisecond ids for ordering
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
    let latest_same = format!("{large_doc}\n<!-- rev 29 -->\n");
    let t0 = Instant::now();
    for _ in 0..20 {
        let res = record_snapshot(root, "docs/large.md", &latest_same, "save").unwrap();
        assert!(res.is_none());
    }
    let snap_dedup_20_ms = t0.elapsed().as_secs_f64() * 1000.0;

    let t0 = Instant::now();
    let mut listed = 0usize;
    for _ in 0..20 {
        listed = list_snapshots(root, "docs/large.md").unwrap().len();
    }
    let snap_list_20_ms = t0.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(listed, 30);

    // 2. Anchor check & proofread benchmark on a 3,000-line doc with 15 anchors sharing 3 C files
    let src_dir = root.join("firmware/Core/Src");
    fs::create_dir_all(&src_dir).unwrap();
    for f in 0..3 {
        let mut c_src = String::new();
        for r in 0..5 {
            c_src.push_str(&format!(
                "// emde:region reg_{f}_{r}\nuint32_t val_{f}_{r} = 0x{f}{r}00U;\n// emde:endregion\n\n"
            ));
        }
        fs::write(src_dir.join(format!("drv_{f}.c")), c_src).unwrap();
    }

    let mut md = String::with_capacity(180_000);
    for f in 0..3 {
        for r in 0..5 {
            md.push_str(&format!(
                "<!-- emde:src=\"firmware/Core/Src/drv_{f}.c\" region=\"reg_{f}_{r}\" hash=\"00000000\" -->\n```c\nuint32_t val_{f}_{r} = 0x{f}{r}00U;\n```\n\n"
            ));
        }
    }
    for i in 0..3000 {
        md.push_str(&format!(
            "Paragraph {i}: PWM timer dead-time insertion and ADC injected channel sampling.\n"
        ));
    }

    let cfg = WorkspaceConfig::default();
    let t0 = Instant::now();
    let mut anchor_cnt = 0usize;
    for _ in 0..10 {
        let res = check_document_anchors(root, &cfg, Some("docs/spec.md"), &md, |_, _, _| None);
        anchor_cnt = res.len();
        assert!(res.iter().all(|a| a.status == "synced"));
    }
    let anchor_10_ms = t0.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(anchor_cnt, 15);

    let t0 = Instant::now();
    for _ in 0..10 {
        let issues = scan_markdown_proofread_with_anchors(
            root,
            &cfg,
            Some("docs/spec.md"),
            &md,
            |_, _, _| None,
        )
        .unwrap();
        assert!(issues.is_empty());
    }
    let proofread_10_ms = t0.elapsed().as_secs_f64() * 1000.0;

    println!(
        "BENCH_EMDE_CORE snap_dedup_20={:.2}ms snap_list_20={:.2}ms anchor_10={:.2}ms proofread_10={:.2}ms",
        snap_dedup_20_ms, snap_list_20_ms, anchor_10_ms, proofread_10_ms
    );
}
