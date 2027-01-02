//! Shared key-string ordering helpers (`2.2-W1-02`).
//!
//! Sorting a collection by a closure monomorphizes the whole stable-sort
//! machinery for every element type (and every closure type), which was ~60 KB
//! of duplicated code in the browser wasm. Building fixed-width string keys
//! and sorting `(String, usize)` pairs keeps a single sort instantiation for
//! all view/grouping/semantics sorts.

pub fn time_key_asc(value: i64) -> String {
    format!("{:020}", value as i128 + (1i128 << 63))
}

pub fn time_key_desc(value: i64) -> String {
    format!("{:020}", i64::MAX as i128 - value as i128)
}

pub fn flag_key(value: bool) -> char {
    if value { '0' } else { '1' }
}

/// Stable order of `(key, input index)` pairs, then the permutation indices.
pub fn order(mut keyed: Vec<(String, usize)>) -> Vec<usize> {
    keyed.sort();
    keyed.into_iter().map(|(_, index)| index).collect()
}

/// Reorder `items` by a string key with one shared sort instantiation.
pub fn reorder<T>(items: Vec<T>, key: impl Fn(&T) -> String) -> Vec<T> {
    if items.len() <= 1 {
        return items;
    }
    let keyed: Vec<(String, usize)> = items
        .iter()
        .enumerate()
        .map(|(index, item)| (key(item), index))
        .collect();
    let mut slots: Vec<Option<T>> = items.into_iter().map(Some).collect();
    order(keyed)
        .into_iter()
        .map(|index| slots[index].take().expect("permutation index"))
        .collect()
}
