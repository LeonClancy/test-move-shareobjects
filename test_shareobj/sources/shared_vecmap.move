module test_shareobj::shared_vecmap;

/// Shared VecMap<u64, u64> for read/write testing.
public struct VecMapStore has key, store {
    id: iota::object::UID,
    map: iota::vec_map::VecMap<u64, u64>,
}

/// Create and share a new VecMapStore.
public entry fun create(ctx: &mut iota::tx_context::TxContext) {
    let store = VecMapStore {
        id: iota::object::new(ctx),
        map: iota::vec_map::empty<u64, u64>(),
    };
    iota::transfer::share_object(store);
}

/// Insert a key/value pair into the shared map.
public entry fun insert(store: &mut VecMapStore, key: u64, value: u64) {
    iota::vec_map::insert(&mut store.map, key, value);
}

/// Check whether a key exists in the shared map.
public entry fun contains(store: &VecMapStore, key: u64) {
    let _exists = iota::vec_map::contains(&store.map, &key);
}
