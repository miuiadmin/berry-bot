//! `berry-schema`: print the Berry protocol v1 JSON Schema document to stdout.
//!
//! Usage:
//!
//! ```text
//! cargo run -p berry-protocol --bin berry-schema > schema/berry-protocol.schema.json
//! ```

fn main() {
    let document = berry_protocol::schema::export_schema_document();
    println!(
        "{}",
        serde_json::to_string_pretty(&document).expect("schema document serializes to JSON")
    );
}
