import { execSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { IotaClient } from '@iota/iota-sdk/client';
import { requestIotaFromFaucetV0 } from '@iota/iota-sdk/faucet';
import { Ed25519Keypair } from '@iota/iota-sdk/keypairs/ed25519';
import { Transaction } from '@iota/iota-sdk/transactions';

type SetupResult = {
    packageId: string;
    sharedObjectId: string;
    ownerAddress: string;
    moduleName: string;
};

type ArgMap = Record<string, string | boolean>;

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
        throw new Error('Set IOTA_PRIVATE_KEY or IOTA_MNEMONIC before running setup.');
    }

    const derivationPath = process.env.IOTA_DERIVATION_PATH;
    return Ed25519Keypair.deriveKeypair(mnemonic, derivationPath);
}

function getPackagePath(): string {
    const custom = process.env.MOVE_PACKAGE_PATH;
    if (custom) {
        return custom;
    }

    const currentFile = fileURLToPath(import.meta.url);
    return path.resolve(path.dirname(currentFile), '../../test_shareobj');
}

async function maybeRequestFaucet(client: IotaClient, address: string) {
    if (process.env.IOTA_USE_FAUCET !== '1') {
        return;
    }

    await requestIotaFromFaucetV0({
        host: 'https://faucet.testnet.iota.cafe',
        recipient: address,
    });
}

async function publishPackage(client: IotaClient, signer: Ed25519Keypair): Promise<string> {
    const packagePath = getPackagePath();
    const output = execSync(
        `iota move build --dump-bytecode-as-base64 --path ${packagePath} --skip-fetch-latest-git-deps`,
        { encoding: 'utf-8' },
    );
    const { modules, dependencies } = JSON.parse(output) as {
        modules: string[];
        dependencies: string[];
    };

    const tx = new Transaction();
    const [upgradeCap] = tx.publish({ modules, dependencies });
    const sender = signer.getPublicKey().toIotaAddress();
    tx.transferObjects([upgradeCap], sender);

    const result = await client.signAndExecuteTransaction({
        signer,
        transaction: tx,
        options: {
            showObjectChanges: true,
            showEffects: true,
        },
    });

    const published = result.objectChanges?.find((change) => change.type === 'published');
    if (!published || published.type !== 'published') {
        throw new Error('Failed to find published package in transaction result.');
    }

    return published.packageId;
}

async function createSharedObject(
    client: IotaClient,
    signer: Ed25519Keypair,
    packageId: string,
    moduleName: string,
    structName: string,
): Promise<string> {
    const tx = new Transaction();
    tx.moveCall({
        target: `${packageId}::${moduleName}::create`,
        arguments: [],
    });

    const result = await client.signAndExecuteTransaction({
        signer,
        transaction: tx,
        options: {
            showObjectChanges: true,
            showEffects: true,
        },
    });

    const typeSuffix = `::${moduleName}::${structName}`;
    const created = result.objectChanges?.find(
        (change) => change.type === 'created' && change.objectType.endsWith(typeSuffix),
    );

    if (!created || created.type !== 'created') {
        throw new Error('Failed to find created shared object in transaction result.');
    }

    return created.objectId;
}

async function main(): Promise<SetupResult> {
    const args = parseArgs(process.argv.slice(2));
    const rpcUrl = process.env.IOTA_RPC_URL ?? 'https://api.testnet.iota.cafe';
    const signer = getKeypair();
    const ownerAddress = signer.getPublicKey().toIotaAddress();

    const client = new IotaClient({ url: rpcUrl });
    await maybeRequestFaucet(client, ownerAddress);

    const moduleName = (args.module as string) ?? process.env.IOTA_MODULE ?? 'shared_counter';
    const structName = moduleName === 'shared_vecmap' ? 'VecMapStore' : 'Counter';

    const packageId = await publishPackage(client, signer);
    const sharedObjectId = await createSharedObject(
        client,
        signer,
        packageId,
        moduleName,
        structName,
    );

    return { packageId, sharedObjectId, ownerAddress, moduleName };
}

main()
    .then((result) => {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    })
    .catch((error) => {
        console.error(error instanceof Error ? error.message : error);
        process.exit(1);
    });
