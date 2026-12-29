//! S-16: `UsageRecord::merge_update` is presence-aware — a cost-only,
//! model-only, cumulative-only or context-only reading never erases the token
//! counters already known; a delta that only carries `output_tokens` keeps
//! `input_tokens` and recomputes the total.

use berry_protocol::{ModelUsageRecord, UsageBreakdownRecord, UsageRecord};

fn delta_output_only(output: i64) -> UsageRecord {
    UsageRecord {
        output_tokens: output,
        ..Default::default()
    }
}

fn result_counts(input: i64, output: i64) -> UsageRecord {
    UsageRecord {
        input_tokens: input,
        output_tokens: output,
        total_tokens: Some(input + output),
        basis: Some("turn".into()),
        ..Default::default()
    }
}

#[test]
fn delta_then_result_keeps_counts_and_totals() {
    let mut acc = UsageRecord::default();
    acc.merge_update(&result_counts(100, 50));
    assert_eq!(acc.input_tokens, 100);
    assert_eq!(acc.output_tokens, 50);
    assert_eq!(acc.total_tokens, Some(150));

    // A later delta that only measures output keeps the known input count.
    acc.merge_update(&delta_output_only(80));
    assert_eq!(acc.input_tokens, 100);
    assert_eq!(acc.output_tokens, 80);
    assert_eq!(acc.total_tokens, Some(180));
}

#[test]
fn cost_only_and_model_only_readings_never_wipe_counters() {
    let mut acc = UsageRecord::default();
    acc.merge_update(&result_counts(100, 50));

    // Cost-only update (cost_usd set, no token counts).
    acc.merge_update(&UsageRecord {
        cost_usd: Some(0.012),
        ..Default::default()
    });
    assert_eq!(acc.input_tokens, 100);
    assert_eq!(acc.output_tokens, 50);
    assert_eq!(acc.total_tokens, Some(150));
    assert_eq!(acc.cost_usd, Some(0.012));

    // Model-only update.
    acc.merge_update(&UsageRecord {
        model: Some("gpt-5".into()),
        ..Default::default()
    });
    assert_eq!(acc.input_tokens, 100);
    assert_eq!(acc.output_tokens, 50);
    assert_eq!(acc.model.as_deref(), Some("gpt-5"));

    // Model-usage-only update.
    acc.merge_update(&UsageRecord {
        model_usage: Some(vec![ModelUsageRecord {
            model: "gpt-5".into(),
            input_tokens: 0,
            output_tokens: 0,
            ..Default::default()
        }]),
        ..Default::default()
    });
    assert_eq!(acc.input_tokens, 100);
    assert_eq!(acc.output_tokens, 50);

    // Cumulative-only update.
    acc.merge_update(&UsageRecord {
        cumulative: Some(UsageBreakdownRecord {
            input_tokens: 100,
            output_tokens: 50,
            total_tokens: Some(150),
            ..Default::default()
        }),
        ..Default::default()
    });
    assert_eq!(acc.input_tokens, 100);
    assert_eq!(acc.output_tokens, 50);
    assert_eq!(acc.total_tokens, Some(150));
    assert!(acc.cumulative.is_some());
}

#[test]
fn context_only_reading_moves_context_figures_only() {
    let mut acc = UsageRecord::default();
    acc.merge_update(&result_counts(100, 50));

    // DSH `usage_update`: context only, no provider numbers.
    acc.merge_update(&UsageRecord {
        context_tokens: Some(120_000),
        context_window: Some(200_000),
        basis: Some("context".into()),
        ..Default::default()
    });
    assert_eq!(acc.input_tokens, 100);
    assert_eq!(acc.output_tokens, 50);
    assert_eq!(acc.total_tokens, Some(150));
    assert_eq!(acc.context_tokens, Some(120_000));
    assert_eq!(acc.context_window, Some(200_000));
    assert_eq!(acc.basis.as_deref(), Some("context"));

    // A later estimate is recorded without touching the counters either.
    acc.merge_update(&UsageRecord {
        estimated: Some(true),
        ..Default::default()
    });
    assert_eq!(acc.input_tokens, 100);
    assert_eq!(acc.output_tokens, 50);
    assert_eq!(acc.estimated, Some(true));
}

#[test]
fn zero_count_reading_is_not_a_reset() {
    let mut acc = UsageRecord::default();
    acc.merge_update(&result_counts(40, 10));
    acc.merge_update(&UsageRecord::default());
    assert_eq!(acc.input_tokens, 40);
    assert_eq!(acc.output_tokens, 10);
    assert_eq!(acc.total_tokens, Some(50));
}
