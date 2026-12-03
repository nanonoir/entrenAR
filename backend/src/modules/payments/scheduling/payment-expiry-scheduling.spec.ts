import { PaymentExpiryScheduling } from "./payment-expiry-scheduling";

const CONFIG = {
  consumerUrl: "https://example.test/wake", currentSigningKey: "current",
  nextSigningKey: "next", origin: "https://example.test", token: "mock",
};
const EXPIRE = { deadline: new Date("2026-12-02T14:10:00Z"), generation: 2, id: "expiry_1234567890", kind: "expire" as const };
const WAKE = { generation: 1, id: "wake_123456789012", kind: "reconcile" as const };

function build() {
  const repository = {
    cancel: jest.fn(),
    schedule: jest.fn(),
    expiryToPublishByAttempt: jest.fn(),
    expiryToPublishByReconcileWake: jest.fn(),
    markPublished: jest.fn(),
  };
  const send = jest.fn().mockResolvedValue({ ok: true });
  const expiry = new PaymentExpiryScheduling(repository, CONFIG, send);
  return { expiry, repository, send };
}

describe("PaymentExpiryScheduling", () => {
  it("repairs the commit-to-publish gap through the previous wake", async () => {
    const { expiry, repository, send } = build();
    repository.expiryToPublishByAttempt.mockResolvedValueOnce(EXPIRE).mockResolvedValueOnce(null);
    await expect(expiry.flushForAttempt("attempt")).resolves.toBe(true);
    expect(send).toHaveBeenCalledWith(CONFIG, EXPIRE);
    expect(repository.markPublished).toHaveBeenCalledWith(EXPIRE);
  });

  it("does not confirm a missing obligation or a newer unpublished generation", async () => {
    const { expiry, repository } = build();
    repository.expiryToPublishByAttempt
      .mockResolvedValueOnce("absent")
      .mockResolvedValueOnce(EXPIRE)
      .mockResolvedValueOnce({ ...EXPIRE, generation: 3 });
    await expect(expiry.flushForAttempt("attempt")).resolves.toBe(false);
    await expect(expiry.flushForAttempt("attempt")).resolves.toBe(false);
  });

  it("does not confirm while publishing or recording acceptance fails", async () => {
    const { expiry, repository, send } = build();
    repository.expiryToPublishByAttempt.mockResolvedValue(EXPIRE);
    send.mockResolvedValueOnce({ ok: false });
    await expect(expiry.flushForAttempt("attempt")).resolves.toBe(false);
    expect(repository.markPublished).not.toHaveBeenCalled();
    repository.markPublished.mockRejectedValueOnce(new Error("db offline"));
    await expect(expiry.flushForAttempt("attempt")).resolves.toBe(false);
  });

  it("can repair an expiry with a predecessor whose lease has not yet expired", async () => {
    const { expiry, repository } = build();
    repository.expiryToPublishByReconcileWake.mockResolvedValue(EXPIRE);
    await expiry.repairLeasedWake(WAKE);
    expect(repository.expiryToPublishByReconcileWake).toHaveBeenCalledWith(WAKE);
    expect(repository.markPublished).toHaveBeenCalledWith(EXPIRE);
  });
});
