module test_shareobj::shared_counter;

/// A shared counter used to stress shared object contention.
public struct Counter has key, store {
    id: iota::object::UID,
    value: u64,
}

/// Create and share a new Counter.
public entry fun create(ctx: &mut iota::tx_context::TxContext) {
    let counter = Counter { id: iota::object::new(ctx), value: 0 };
    iota::transfer::share_object(counter);
}

/// Mutate the shared counter to force serialization.
public entry fun increment(counter: &mut Counter) {
    counter.value = counter.value + 1;
}

/// Read-only access for mixed read/write tests.
public entry fun touch(_counter: &Counter) {
    // no-op
}

public fun value(counter: &Counter): u64 {
    counter.value
}
