// Moves costPrice from public `products` documents into `product_private`.
// Preview (changes nothing):  node migrate-cost-prices.js
// Migrate:                    node migrate-cost-prices.js --apply
// Credentials come from the environment (for example, variables set in Render):
//   FIREBASE_SERVICE_ACCOUNT (the whole JSON), or
//   FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY.
// Do not deploy this with the website.
const fs = require('fs');
const { initializeApp, applicationDefault, cert } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');

function credential() {
  const { FIREBASE_SERVICE_ACCOUNT: json, FIREBASE_CLIENT_EMAIL: clientEmail,
    FIREBASE_PRIVATE_KEY: privateKey } = process.env;
  if (json) return cert(JSON.parse(json));
  if (clientEmail && privateKey) {
    return cert({ projectId: 'starlane-stream', clientEmail,
      privateKey: privateKey.replace(/\\n/g, '\n') });
  }
  return applicationDefault();
}

initializeApp({ credential: credential(), projectId: 'starlane-stream' });
const db = getFirestore();
const APPLY = process.argv.includes('--apply');

// Decides what to do with one product. Never guesses between conflicting values.
function plan(product, priv) {
  if (!product || !('costPrice' in product)) return { action: 'none' };
  const cost = product.costPrice === '' ? null : product.costPrice;

  if (typeof product.shopId !== 'string' || !product.shopId) {
    return { action: 'skip', why: 'no shopId' };
  }
  if (cost !== null && !(Number.isFinite(cost) && cost >= 0)) {
    return { action: 'skip', why: `invalid costPrice ${JSON.stringify(cost)}` };
  }
  if (priv && priv.shopId !== product.shopId) {
    return { action: 'skip', why: `private document belongs to shop ${priv.shopId}` };
  }
  if (priv && priv.costPrice !== undefined) {
    if (cost !== null && priv.costPrice !== cost) {
      return { action: 'skip', why: `public cost ${cost} differs from private cost ${priv.costPrice}` };
    }
    return { action: 'remove' }; // private copy is already correct
  }
  return { action: 'copy', cost };
}

async function handle(ref) {
  const privRef = db.collection('product_private').doc(ref.id);

  // One transaction: the public field is only removed if the private copy is saved.
  return db.runTransaction(async tx => {
    const [snap, privSnap] = await tx.getAll(ref, privRef);
    const product = snap.data();
    const priv = privSnap.exists ? privSnap.data() : null;
    const result = plan(product, priv);

    if (APPLY && (result.action === 'copy' || result.action === 'remove')) {
      if (result.action === 'copy') {
        const data = {
          productId: ref.id,
          shopId: product.shopId,
          costPrice: result.cost,
          updatedAt: FieldValue.serverTimestamp()
        };
        if (!priv) data.createdAt = FieldValue.serverTimestamp();
        tx.set(privRef, data, { merge: true });
      }
      tx.update(ref, { costPrice: FieldValue.delete() });
    }
    return result;
  });
}

async function main() {
  const all = await db.collection('products').get();
  const targets = all.docs.filter(d => 'costPrice' in d.data());
  console.log(`${all.size} products, ${targets.length} with a public costPrice.`);
  if (!targets.length) return;

  if (APPLY) {
    const file = `cost-backup-${Date.now()}.json`;
    const backup = targets.map(d => ({ id: d.id, shopId: d.data().shopId, costPrice: d.data().costPrice }));
    fs.writeFileSync(file, JSON.stringify(backup, null, 2), { mode: 0o600 });
    console.log(`Backup written to ${file} (keep it private).`);
  }

  const totals = { copy: 0, remove: 0, skip: 0, none: 0, failed: 0 };
  for (const doc of targets) {
    try {
      const result = await handle(doc.ref);
      totals[result.action]++;
      console.log(`${result.action.padEnd(6)} ${doc.id}${result.why ? '  (' + result.why + ')' : ''}`);
    } catch (error) {
      totals.failed++;
      console.error(`failed ${doc.id}: ${error.message}`);
    }
  }

  console.log(`\n${APPLY ? 'Done' : 'Preview only, nothing changed'}: ` +
    `${totals.copy} copy, ${totals.remove} remove duplicate, ${totals.skip} skipped, ${totals.failed} failed.`);
  if (totals.skip || totals.failed) {
    console.log('Skipped and failed products still expose costPrice. Fix them and run again.');
    process.exitCode = 1;
  }
}

main().catch(error => { console.error(error.message); process.exit(1); });
