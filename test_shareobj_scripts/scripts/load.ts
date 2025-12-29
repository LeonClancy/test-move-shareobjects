import { IotaClient } from '@iota/iota-sdk/client';
import { Ed25519Keypair } from '@iota/iota-sdk/keypairs/ed25519';
import { Inputs } from '@iota/iota-sdk/transactions';
import { Transaction } from '@iota/iota-sdk/transactions';

type ArgMap = Record<string, string | boolean>;

type GasRef = {
    objectId: string;
    version: string;
    digest: string;
};

type GasCoinInfo = GasRef & {
    balance: bigint;
};

type SharedRef = {
    objectId: string;
    initialSharedVersion: string;
};

function parseArgs(argv: string[]): ArgMap {
    const args: ArgMap = {};
    for (let i = 0; i < argv.length; i += 1) {
        const current = argv[i] ?? '';
        if (!current.startsWith('--')) {
            continue;
        }
        const [key, inlineValue] = current.slice(2).split('=', 2);
        if (inlineValue !== undefined) {
            args[key] = inlineValue;
            continue;
        }
        const next = argv[i + 1];
        if (next && !next.startsWith('--')) {
            args[key] = next;
            i += 1;
        } else {
            args[key] = true;
        }
    }
    return args;
}

function getKeypair(): Ed25519Keypair {
    const privateKey = process.env.IOTA_PRIVATE_KEY;
    if (privateKey) {
        return Ed25519Keypair.fromSecretKey(privateKey);
    }

    const mnemonic = process.env.IOTA_MNEMONIC;
    if (!mnemonic) {
        throw new Error('Set IOTA_PRIVATE_KEY or IOTA_MNEMONIC before running load test.');
    }

    const derivationPath = process.env.IOTA_DERIVATION_PATH;
    return Ed25519Keypair.deriveKeypair(mnemonic, derivationPath);
}

async function getAllCoins(
    client: IotaClient,
    owner: string,
    max?: number,
): Promise<GasCoinInfo[]> {
    const coins: GasCoinInfo[] = [];
    let cursor: string | null = null;

    while (true) {
        const page = await client.getCoins({ owner, cursor, limit: 50 });
        coins.push(
            ...page.data.map((coin) => ({
                objectId: coin.coinObjectId,
                version: coin.version,
                digest: coin.digest,
                balance: BigInt(coin.balance),
            })),
        );
        if (!page.hasNextPage || !page.nextCursor) {
            break;
        }
        if (max && coins.length >= max) {
            break;
        }
        cursor = page.nextCursor;
    }

    return coins;
}

async function splitGasCoins(
    client: IotaClient,
    signer: Ed25519Keypair,
    owner: string,
    count: number,
    amount: bigint,
    gasCoin: GasCoinInfo,
) {
    const tx = new Transaction();
    tx.setSender(owner);
    tx.setGasPayment([
        {
            objectId: gasCoin.objectId,
            version: gasCoin.version,
            digest: gasCoin.digest,
        },
    ]);
    const amounts = Array.from({ length: count }, () => amount);
    const newCoins = tx.splitCoins(tx.gas, amounts);
    const transferCoins = amounts.map((_, index) => newCoins[index]);
    tx.transferObjects(transferCoins, owner);

    const result = await client.signAndExecuteTransaction({
        signer,
        transaction: tx,
        options: { showEffects: true },
    });
    await client.waitForTransaction({ digest: result.digest });
}

async function ensureGasCoins(
    client: IotaClient,
    signer: Ed25519Keypair,
    owner: string,
    target: number,
    amount: bigint,
    minBalance: bigint,
    forceSplit: boolean,
): Promise<GasRef[]> {
    const maxFetch = Math.max(target, 200);
    let coins = await getAllCoins(client, owner, maxFetch);

    const selectCoins = (excludeIds: Set<string>) =>
        coins
            .filter((coin) => coin.balance >= minBalance && !excludeIds.has(coin.objectId))
            .sort((a, b) => (a.balance > b.balance ? -1 : 1))
            .slice(0, target)
            .map(({ objectId, version, digest }) => ({ objectId, version, digest }));

    if (!forceSplit) {
        const selected = selectCoins(new Set());
        if (selected.length >= target) {
            return selected;
        }
    }

    const sortedByBalance = [...coins].sort((a, b) => (a.balance > b.balance ? -1 : 1));
    const sourceCoin = sortedByBalance[0];
    if (!sourceCoin) {
        throw new Error('No gas coin available for splitting.');
    }

    await splitGasCoins(client, signer, owner, target, amount, sourceCoin);
    coins = await getAllCoins(client, owner, maxFetch);
    const selected = selectCoins(new Set([sourceCoin.objectId]));
    if (selected.length < target) {
        throw new Error('Not enough gas coins to start the load test.');
    }

    return selected;
}

async function getSharedRef(client: IotaClient, objectId: string): Promise<SharedRef> {
    const response = await client.getObject({
        id: objectId,
        options: { showOwner: true },
    });

    if (!response.data || !response.data.owner || !('Shared' in response.data.owner)) {
        throw new Error('Shared object not found or not shared.');
    }

    return {
        objectId,
        initialSharedVersion: response.data.owner.Shared.initial_shared_version,
    };
}

function percentile(values: number[], pct: number): number {
    if (values.length === 0) {
        return 0;
    }
    const sorted = [...values].sort((a, b) => a - b);
    const idx = Math.floor((pct / 100) * (sorted.length - 1));
    return sorted[idx] ?? 0;
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const rpcUrl = (args.rpc as string) ?? process.env.IOTA_RPC_URL ?? 'https://api.testnet.iota.cafe';
    const packageId = (args.package as string) ?? process.env.IOTA_PACKAGE_ID;
    const sharedObjectId = (args.shared as string) ?? process.env.IOTA_SHARED_OBJECT_ID;

    if (!packageId || !sharedObjectId) {
        throw new Error('Provide --package and --shared (or IOTA_PACKAGE_ID/IOTA_SHARED_OBJECT_ID).');
    }

    const mode = ((args.mode as string) ?? 'write').toLowerCase();
    const moduleName = (args.module as string) ?? process.env.IOTA_MODULE ?? 'shared_counter';
    const isVecMap = moduleName === 'shared_vecmap';
    const total = Number((args.total as string) ?? 200);
    const concurrency = Number((args.concurrency as string) ?? 10);
    const gasBudget = BigInt((args['gas-budget'] as string) ?? 10_000_000);
    const gasCoinAmount = BigInt((args['gas-coin-amount'] as string) ?? 200_000_000);
    const keyBase = BigInt((args['key-base'] as string) ?? Date.now());
    const forceSplit =
        args['force-split'] === true ||
        args['force-split'] === 'true' ||
        args['force-split'] === '1';

    const signer = getKeypair();
    const owner = signer.getPublicKey().toIotaAddress();
    const client = new IotaClient({ url: rpcUrl });

    const sharedRef = await getSharedRef(client, sharedObjectId);
    const minBalance = gasBudget + gasBudget / 2n;
    const gasCoins = await ensureGasCoins(
        client,
        signer,
        owner,
        concurrency,
        gasCoinAmount,
        minBalance,
        forceSplit,
    );

    let sent = 0;
    let completed = 0;
    let success = 0;
    let failed = 0;
    let lockErrors = 0;
    const errorCounts = new Map<string, number>();
    const latencies: number[] = [];

    const start = Date.now();

    const workers = Array.from({ length: concurrency }, (_, workerIndex) => {
        let gasRef = gasCoins[workerIndex];

        return (async () => {
            while (true) {
                const current = sent;
                if (current >= total) {
                    break;
                }
                sent += 1;

                const t0 = Date.now();
                try {
                    const tx = new Transaction();
                    tx.setSender(owner);
                    tx.setGasBudget(gasBudget);
                    tx.setGasPayment([gasRef]);

                    const useWrite = mode === 'write' || (mode === 'mixed' && current % 2 === 0);
                    const target = isVecMap
                        ? `${packageId}::${moduleName}::${useWrite ? 'insert' : 'contains'}`
                        : `${packageId}::${moduleName}::${useWrite ? 'increment' : 'touch'}`;
                    const callArgs = [
                        tx.object(
                            Inputs.SharedObjectRef({
                                objectId: sharedRef.objectId,
                                initialSharedVersion: sharedRef.initialSharedVersion,
                                mutable: useWrite,
                            }),
                        ),
                    ];

                    if (isVecMap) {
                        const key = keyBase + BigInt(current);
                        if (useWrite) {
                            callArgs.push(tx.pure.u64(key), tx.pure.u64(key + 1n));
                        } else {
                            callArgs.push(tx.pure.u64(key));
                        }
                    }

                    tx.moveCall({
                        target,
                        arguments: callArgs,
                    });

                    const result = await client.signAndExecuteTransaction({
                        signer,
                        transaction: tx,
                        options: { showEffects: true },
                    });

                    const status = result.effects?.status.status;
                    if (status === 'success') {
                        success += 1;
                    } else {
                        failed += 1;
                        const message = result.effects?.status.error ?? 'Execution failed';
                        errorCounts.set(message, (errorCounts.get(message) ?? 0) + 1);
                        if (/lock|locked|shared/i.test(message)) {
                            lockErrors += 1;
                        }
                    }

                    const nextGas = result.effects?.gasObject?.reference;
                    if (nextGas) {
                        gasRef = {
                            objectId: nextGas.objectId,
                            version: nextGas.version,
                            digest: nextGas.digest,
                        };
                    }
                } catch (error) {
                    failed += 1;
                    const message = error instanceof Error ? error.message : String(error);
                    errorCounts.set(message, (errorCounts.get(message) ?? 0) + 1);
                    if (/lock|locked|shared/i.test(message)) {
                        lockErrors += 1;
                    }
                } finally {
                    latencies.push(Date.now() - t0);
                    completed += 1;
                }
            }
        })();
    });

    await Promise.all(workers);

    const durationMs = Date.now() - start;
    const durationSec = durationMs / 1000;
    const tps = durationSec > 0 ? success / durationSec : 0;

    const output = {
        total,
        completed,
        success,
        failed,
        lockErrors,
        durationMs,
        tps: Number(tps.toFixed(2)),
        latencyMs: {
            avg: latencies.length
                ? Math.round(latencies.reduce((sum, v) => sum + v, 0) / latencies.length)
                : 0,
            p50: percentile(latencies, 50),
            p95: percentile(latencies, 95),
            max: Math.max(0, ...latencies),
        },
        topErrors: [...errorCounts.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 5)
            .map(([message, count]) => ({ message, count })),
    };

    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
});
