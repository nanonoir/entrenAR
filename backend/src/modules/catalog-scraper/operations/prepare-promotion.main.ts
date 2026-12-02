import { parsePreparePromotionArgs, preparePromotion } from "./prepare-promotion.command";

async function main(): Promise<void> {
  try {
    const result = await preparePromotion(parsePreparePromotionArgs(process.argv.slice(2)));
    process.stdout.write(`${JSON.stringify({ ok: true, code: "PROMOTION_PREPARED", ...result })}\n`);
  } catch {
    process.stdout.write(`${JSON.stringify({ ok: false, code: "PROMOTION_PREPARATION_FAILED" })}\n`);
    process.exitCode = 2;
  }
}

void main();
