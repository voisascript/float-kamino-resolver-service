import express from 'express';
import cors from 'cors';
import { z } from 'zod';
import { PublicKey } from '@solana/web3.js';
import {
  DEVNET_KAMINO_VAULT_ADDRESS,
  resolveKaminoAccounts,
  buildDeployToKaminoAccounts,
  buildRecallFromKaminoAccounts,
  type FloatKaminoContext,
  type ResolvedKaminoAccounts
} from './kamino.js';

const PORT = Number(process.env.PORT ?? 8787);
const RPC_URL = process.env.SOLANA_RPC_URL ?? 'https://api.devnet.solana.com';
const API_KEY = process.env.RESOLVER_API_KEY ?? ''; // shared secret with frontend
const ALLOW_ORIGIN = process.env.CORS_ORIGIN ?? 'http://localhost:5173';

const bodySchema = z.object({
  group: z.string().min(32), // group PDA base58
  creator: z.string().min(32), // group creator (authority in seeds)
  settlementMint: z.string().min(32),
  vault: z.string().min(32).optional(),
  groupName: z.string().min(1).max(32).optional() // only needed if builders need it
});

function pkStr(v: unknown): string {
  if (v instanceof PublicKey) return v.toBase58();
  if (typeof v === 'string') return v;
  throw new Error(`Not a pubkey: ${typeof v}`);
}

function metaToJson(m: { pubkey: PublicKey; isWritable: boolean; isSigner: boolean }) {
  return {
    pubkey: m.pubkey.toBase58(),
    isWritable: m.isWritable,
    isSigner: m.isSigner
  };
}

function accountsToBase58(rec: Record<string, PublicKey>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec)) out[k] = pkStr(v);
  return out;
}

const app = express();
app.use(
  cors({
    origin: ALLOW_ORIGIN.split(',').map((s) => s.trim()),
    methods: ['POST', 'OPTIONS'],
    allowedHeaders: ['content-type', 'authorization', 'x-api-key']
  })
);
app.use(express.json({ limit: '32kb' }));

app.get('/health', (_req, res) => res.json({ ok: true }));

app.post('/resolve-kamino', async (req, res) => {
  try {
    if (API_KEY && req.header('x-api-key') !== API_KEY) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.flatten() });
    }

    const { group, creator, settlementMint, vault, groupName } = parsed.data;
    const groupPk = new PublicKey(group);
    const creatorPk = new PublicKey(creator);
    const poolPda = PublicKey.findProgramAddressSync(
      [Buffer.from('pool'), groupPk.toBuffer()],
      new PublicKey(process.env.FLOAT_PROGRAM_ID ?? 'GUFWB2jfAK5e8QSra1d2XrqrwBCBr7k3f2FwDWr8CE8m')
    )[0];

    const resolved: ResolvedKaminoAccounts = await resolveKaminoAccounts({
      vaultAddress: vault ?? DEVNET_KAMINO_VAULT_ADDRESS,
      poolPda: poolPda.toBase58(),
      creator: creatorPk.toBase58(),
      settlementMint,
      rpcUrl: RPC_URL
    });

    console.log('depositAccounts keys', Object.keys(resolved.depositAccounts ?? {}));
    console.log('withdrawAccounts keys', Object.keys(resolved.withdrawAccounts ?? {}));
    console.log('withdrawAccounts', JSON.stringify(resolved.withdrawAccounts, null, 2));
    console.log('vaultAddress', resolved.vaultAddress);

    // Minimal stub program object — builders only need resolved + pubkeys
    const ctx = {
      program: null as any,
      groupName: groupName ?? '',
      creator: creatorPk,
      creatorAuthority: creatorPk,
      groupPda: groupPk,
      poolPda,
      settlementMint: new PublicKey(settlementMint),
      resolved
    } satisfies FloatKaminoContext;

    let deploy, recall, recallError;
    try {
      deploy = buildDeployToKaminoAccounts(ctx);
    } catch (e) {
      console.error('deploy build failed', e);
      throw e;
    }
    try {
      recall = buildRecallFromKaminoAccounts(ctx);
    } catch (e) {
      recallError = e;
      console.error('recall build failed', e);
      // still return deploy so you can test deposit→deploy
      recall = null;
    }

    // Cache-friendly payload (all base58)
    return res.json({
      ok: true,
      pool: poolPda.toBase58(),
      vault: resolved.vaultAddress,
      sharesMint: resolved.sharesMint,
      reserveAddress: resolved.reserveAddress,
      deploy: {
        accounts: accountsToBase58(deploy.accounts),
        remainingAccounts: deploy.remainingAccounts.map(metaToJson)
      },
      recall: recall ? {
        accounts: accountsToBase58(recall.accounts),
        remainingAccounts: recall.remainingAccounts.map(metaToJson)
      }: null,
      recallError: recall ? undefined : String(recallError),
      resolvedAt: new Date().toISOString()
    });
  } catch (e) {
    console.error('resolve-kamino', e);
    const message = e instanceof Error ? e.message : String(e);
    return res.status(500).json({ error: message });
  }
});

app.listen(PORT, () => {
  console.log(`kamino-resolver on :${PORT}`);
});