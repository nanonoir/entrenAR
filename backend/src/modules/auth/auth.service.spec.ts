import { UnauthorizedException } from "@nestjs/common";
import { createHmac } from "node:crypto";
import { ConfigService } from "@nestjs/config";
import { JwtService } from "@nestjs/jwt";
import { Reflector } from "@nestjs/core";
import type { ExecutionContext } from "@nestjs/common";

import type { AppConfig } from "../../config/app.config";
import type { CrmAuthConfig } from "../../common/auth/demo-access";
import { NODE_ENV } from "../../config/app.config";
import { ERROR_CODE } from "../../common/errors/api-error.response";
import { ROLE, RolesGuard } from "../../common/guards/roles.guard";
import { PrismaService } from "../../common/prisma/prisma.service";
import { UsersService, type AuthUser } from "../users/users.service";
import { AuthService, PASSWORD_RESET_TOKEN_TTL_SECONDS } from "./auth.service";
import { RefreshSessionType } from "../../generated/prisma/enums";

const ADMIN_USER: AuthUser = {
  birthDate: new Date("1985-04-12T00:00:00.000Z"),
  dni: "12345678",
  email: "admin@entrenar.test",
  firstName: "Admin",
  gender: "other",
  id: "admin-user-id",
  lastName: "EntrenAR",
  passwordHash: "stored-hash",
  phone: "+54 11 5555-5555",
  role: ROLE.ADMIN,
};

const REPLACEMENT_PASSWORD = "ReplacementPassword123!";
const DEMO_IDENTITY = { ownerEmail: "owner@entrenar.test", demoEmails: ADMIN_USER.email.toUpperCase() };

describe("auth.service", () => {
  it("stamps demo admin access from the server allowlist and blocks demo password recovery", async () => {
    const harness = createHarness(NODE_ENV.TEST, true, DEMO_IDENTITY);
    harness.users.findByEmail.mockResolvedValue(ADMIN_USER);
    harness.users.verifyPassword.mockResolvedValue(true);

    await harness.service.loginAdmin(ADMIN_USER.email, "correct-password");
    expect(harness.jwt.signAsync).toHaveBeenCalledWith(
      { adminAccess: "demo", role: ROLE.ADMIN, sessionType: RefreshSessionType.ADMIN, userId: ADMIN_USER.id },
      { expiresIn: 900 },
    );

    await expect(harness.service.forgotPassword(ADMIN_USER.email)).resolves.toEqual({ ok: true });
    expect(harness.prisma.passwordResetToken.create).not.toHaveBeenCalled();
  });

  it.each([
    undefined,
    { ownerEmail: ADMIN_USER.email, demoEmails: ADMIN_USER.email },
    { ownerEmail: "owner@entrenar.test", demoEmails: "somebody@entrenar.test" },
  ])("does not issue admin sessions for invalid config or an unknown admin (%j)", async (identity) => {
    const harness = createHarness(NODE_ENV.TEST, true, identity);
    harness.users.findByEmail.mockResolvedValue(ADMIN_USER);
    harness.users.verifyPassword.mockResolvedValue(true);
    harness.prisma.refreshToken.findUnique.mockResolvedValue({
      user: ADMIN_USER, sessionType: RefreshSessionType.ADMIN, expiresAt: new Date(Date.now() + 60_000),
    });

    await expect(harness.service.loginAdmin(ADMIN_USER.email, "correct-password")).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(harness.service.refresh("existing-token", RefreshSessionType.ADMIN)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(harness.jwt.signAsync).not.toHaveBeenCalled();
    expect(harness.prisma.refreshToken.create).not.toHaveBeenCalled();
    expect(harness.prisma.$transaction).not.toHaveBeenCalled();
  });

  it("checks current role at refresh and issues only a demo token for an eligible demo account", async () => {
    const harness = createHarness(NODE_ENV.TEST, true, DEMO_IDENTITY);
    const token = {
      id: "admin-refresh", userId: ADMIN_USER.id, user: ADMIN_USER,
      sessionType: RefreshSessionType.ADMIN, expiresAt: new Date(Date.now() + 60_000),
    };
    harness.prisma.refreshToken.findUnique.mockResolvedValueOnce({ ...token, user: { ...ADMIN_USER, role: ROLE.CUSTOMER } })
      .mockResolvedValueOnce(token);
    await expect(harness.service.refresh("existing-token", RefreshSessionType.ADMIN)).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(harness.service.refresh("existing-token", RefreshSessionType.ADMIN)).resolves.toHaveProperty("accessToken");
    expect(harness.jwt.signAsync).toHaveBeenCalledTimes(1);
    expect(harness.jwt.signAsync).toHaveBeenCalledWith(expect.objectContaining({ adminAccess: "demo" }), { expiresIn: 900 });
  });

  it("rejects a pre-existing valid reset token and direct password changes for a demo identity", async () => {
    const harness = createHarness(NODE_ENV.TEST, true, DEMO_IDENTITY);
    harness.prisma.passwordResetToken.findUnique.mockResolvedValue({
      id: "old-token", userId: ADMIN_USER.id, user: ADMIN_USER, usedAt: null, expiresAt: new Date(Date.now() + 60_000),
    });
    harness.users.findById.mockResolvedValue(ADMIN_USER);
    harness.users.verifyPassword.mockResolvedValue(true);

    await expect(harness.service.resetPassword("existing-reset-token", REPLACEMENT_PASSWORD))
      .rejects.toMatchObject({ response: { code: ERROR_CODE.INVALID_RESET_TOKEN }, status: 400 });
    await expect(harness.service.changePassword(ADMIN_USER.id, "CurrentPassword123!", REPLACEMENT_PASSWORD))
      .rejects.toBeInstanceOf(UnauthorizedException);
    expect(harness.users.hashPassword).not.toHaveBeenCalled();
    expect(harness.prisma.$transaction).not.toHaveBeenCalled();
  });

  it("issues a short-lived access token and persists a refresh token on successful login", async () => {
    const harness = createHarness();
    harness.users.findByEmail.mockResolvedValue(ADMIN_USER);
    harness.users.verifyPassword.mockResolvedValue(true);

    const session = await harness.service.loginAdmin(ADMIN_USER.email, "correct-password");

    expect(harness.users.verifyPassword).toHaveBeenCalledWith("correct-password", ADMIN_USER.passwordHash);
    expect(harness.jwt.signAsync).toHaveBeenCalledWith(
      { adminAccess: "owner", role: ROLE.ADMIN, sessionType: RefreshSessionType.ADMIN, userId: ADMIN_USER.id },
       { expiresIn: 900 },
    );
    expect(harness.prisma.refreshToken.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        sessionType: RefreshSessionType.ADMIN,
        userId: ADMIN_USER.id,
      }),
    }));
    expect(session).toEqual(expect.objectContaining({
      accessToken: "signed-access-token",
      user: expect.objectContaining({
        email: ADMIN_USER.email,
        id: ADMIN_USER.id,
        role: ROLE.ADMIN,
      }),
    }));
    expect(session.refreshToken).toHaveLength(64);
    expect(session.sessionType).toBe(RefreshSessionType.ADMIN);
    expect(session.idleExpiresAt).toEqual(expect.any(Date));
  });

  it("rejects administrator credentials from the customer login boundary", async () => {
    const harness = createHarness();
    harness.users.findByEmail.mockResolvedValue(ADMIN_USER);
    harness.users.verifyPassword.mockResolvedValue(true);

    await expect(harness.service.login(ADMIN_USER.email, "correct-password")).rejects.toMatchObject({
      response: { code: ERROR_CODE.INVALID_CREDENTIALS, ok: false },
      status: 401,
    });
    expect(harness.prisma.refreshToken.create).not.toHaveBeenCalled();
  });

  it("accepts an immediate ADMIN duplicate refresh without rotating again", async () => {
    const harness = createHarness();
    const original = "original-admin-refresh-token";
    const revokedAt = new Date();
    const successorIssuedAt = revokedAt;
    const successor = createHmac(
      "sha256",
      "refresh-secret-with-at-least-thirty-two-characters:refresh-successor",
    ).update(`${original}:${successorIssuedAt.toISOString()}`).digest("base64url");
    const storedToken = {
      expiresAt: new Date(Date.now() + 60_000),
      id: "refresh-token-id",
      revokedAt,
      sessionType: RefreshSessionType.ADMIN,
      successorIssuedAt,
      successorTokenHash: createHmac(
        "sha256",
        "refresh-secret-with-at-least-thirty-two-characters:refresh-token",
      ).update(successor).digest("hex"),
      user: ADMIN_USER,
      userId: ADMIN_USER.id,
    };
    harness.prisma.refreshToken.findUnique.mockResolvedValue(storedToken);

    await expect(harness.service.refresh(original, RefreshSessionType.ADMIN)).resolves.toEqual(expect.objectContaining({
      refreshToken: successor,
      sessionType: RefreshSessionType.ADMIN,
    }));
    expect(harness.transaction.refreshToken.create).not.toHaveBeenCalled();
  });

  it("rejects cross-context refresh and scopes logout to the presented lineage", async () => {
    const harness = createHarness();
    harness.prisma.refreshToken.findUnique.mockResolvedValue({
      expiresAt: new Date(Date.now() + 60_000),
      id: "admin-refresh-id",
      revokedAt: null,
      sessionType: RefreshSessionType.ADMIN,
      user: ADMIN_USER,
      userId: ADMIN_USER.id,
    });

    await expect(harness.service.refresh("admin-refresh-token")).rejects.toBeInstanceOf(UnauthorizedException);
    expect(harness.prisma.refreshToken.updateMany).not.toHaveBeenCalled();

    await harness.service.logout("admin-refresh-token", RefreshSessionType.ADMIN);
    expect(harness.prisma.refreshToken.updateMany).toHaveBeenCalledWith({
      data: { revokedAt: expect.any(Date) },
      where: {
        revokedAt: null,
        sessionType: RefreshSessionType.ADMIN,
        tokenHash: expect.any(String),
      },
    });
  });

  it("fails closed on a late ADMIN replay without revoking CUSTOMER sessions", async () => {
    const harness = createHarness();
    harness.prisma.refreshToken.findUnique.mockResolvedValue({
      expiresAt: new Date(Date.now() + 60_000),
      id: "late-admin-refresh-id",
      revokedAt: new Date(Date.now() - 10_000),
      sessionType: RefreshSessionType.ADMIN,
      successorIssuedAt: new Date(Date.now() - 10_000),
      successorTokenHash: "not-the-successor",
      user: ADMIN_USER,
      userId: ADMIN_USER.id,
    });

    await expect(harness.service.refresh("late-admin-refresh-token", RefreshSessionType.ADMIN)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(harness.prisma.refreshToken.updateMany).toHaveBeenCalledWith({
      data: { revokedAt: expect.any(Date) },
      where: { revokedAt: null, sessionType: RefreshSessionType.ADMIN, userId: ADMIN_USER.id },
    });
  });

  it("returns an account-aware current-user projection without secrets", async () => {
    const harness = createHarness();
    harness.users.findPublicById.mockResolvedValue({
      birthDate: "1985-04-12",
      dni: ADMIN_USER.dni,
      email: ADMIN_USER.email,
      firstName: ADMIN_USER.firstName,
      gender: ADMIN_USER.gender,
      id: ADMIN_USER.id,
      lastName: ADMIN_USER.lastName,
      phone: ADMIN_USER.phone,
      role: ADMIN_USER.role,
    });

    const user = await harness.service.getCurrentUser(ADMIN_USER.id);

    expect(user).toEqual(expect.objectContaining({
      birthDate: "1985-04-12",
      email: ADMIN_USER.email,
      firstName: ADMIN_USER.firstName,
      id: ADMIN_USER.id,
      role: ADMIN_USER.role,
    }));
    expect(user).not.toHaveProperty("passwordHash");
    expect(user).not.toHaveProperty("refreshToken");
    expect(user).not.toHaveProperty("resetToken");
  });

  it("changes the password only after verifying the current password and revokes refresh sessions", async () => {
    const harness = createHarness();
    harness.users.findById.mockResolvedValue(ADMIN_USER);
    harness.users.verifyPassword.mockResolvedValue(true);
    harness.users.hashPassword.mockResolvedValue("replacement-password-hash");

    await expect(harness.service.changePassword(
      ADMIN_USER.id,
      "CurrentPassword123!",
      REPLACEMENT_PASSWORD,
    )).resolves.toEqual({ ok: true });

    expect(harness.users.verifyPassword).toHaveBeenCalledWith("CurrentPassword123!", ADMIN_USER.passwordHash);
    expect(harness.users.hashPassword).toHaveBeenCalledWith(REPLACEMENT_PASSWORD);
    expect(harness.transaction.user.update).toHaveBeenCalledWith({
      data: { passwordHash: "replacement-password-hash" },
      where: { id: ADMIN_USER.id },
    });
    expect(harness.transaction.refreshToken.updateMany).toHaveBeenCalledWith({
      data: { revokedAt: expect.any(Date) },
      where: { revokedAt: null, userId: ADMIN_USER.id },
    });
  });

  it("does not change the password when the current password is invalid", async () => {
    const harness = createHarness();
    harness.users.findById.mockResolvedValue(ADMIN_USER);
    harness.users.verifyPassword.mockResolvedValue(false);

    await expect(harness.service.changePassword(
      ADMIN_USER.id,
      "WrongPassword123!",
      REPLACEMENT_PASSWORD,
    )).rejects.toMatchObject({
      response: {
        code: ERROR_CODE.INVALID_CREDENTIALS,
        ok: false,
      },
      status: 401,
    });

    expect(harness.users.hashPassword).not.toHaveBeenCalled();
    expect(harness.prisma.$transaction).not.toHaveBeenCalled();
  });

  it("rejects an invalid replacement before loading the account or mutating sessions", async () => {
    const harness = createHarness();

    await expect(harness.service.changePassword(
      ADMIN_USER.id,
      "CurrentPassword123!",
      "short",
    )).rejects.toMatchObject({
      response: {
        code: ERROR_CODE.VALIDATION_ERROR,
        ok: false,
      },
      status: 400,
    });

    expect(harness.users.findById).not.toHaveBeenCalled();
    expect(harness.users.hashPassword).not.toHaveBeenCalled();
    expect(harness.prisma.$transaction).not.toHaveBeenCalled();
  });

  it("returns the same forgot-password response for known and unknown emails", async () => {
    const harness = createHarness();
    harness.users.findByEmail.mockResolvedValue(ADMIN_USER);

    const knownResponse = await harness.service.forgotPassword(ADMIN_USER.email);
    const delivery = harness.resetDelivery.deliverPasswordReset.mock.calls[0]![0];
    const storedToken = harness.prisma.passwordResetToken.create.mock.calls[0]![0];

    harness.users.findByEmail.mockResolvedValue(null);
    const unknownResponse = await harness.service.forgotPassword("unknown@entrenar.test");

    expect(knownResponse).toEqual({ ok: true });
    expect(unknownResponse).toEqual(knownResponse);
    expect(storedToken).toEqual(expect.objectContaining({
      data: expect.objectContaining({
        expiresAt: expect.any(Date),
        tokenHash: expect.any(String),
        userId: ADMIN_USER.id,
      }),
    }));
    expect(delivery).toEqual(expect.objectContaining({
      email: ADMIN_USER.email,
      expiresAt: expect.any(Date),
      token: expect.any(String),
    }));
    expect(storedToken.data.tokenHash).not.toBe(delivery.token);
    expect(knownResponse).not.toHaveProperty("token");
    expect(harness.resetDelivery.deliverPasswordReset).toHaveBeenCalledTimes(1);
  });

  it("consumes a valid reset token, changes the password, and revokes refresh sessions", async () => {
    const harness = createHarness();
    const rawToken = "valid-reset-credential";
    const storedToken = {
      expiresAt: new Date(Date.now() + PASSWORD_RESET_TOKEN_TTL_SECONDS * 1_000),
      id: "password-reset-token-id",
      tokenHash: "stored-reset-hash",
      usedAt: null as Date | null,
      user: ADMIN_USER,
      userId: ADMIN_USER.id,
    };
    harness.prisma.passwordResetToken.findUnique.mockResolvedValue(storedToken);
    harness.users.hashPassword.mockResolvedValue("reset-password-hash");

    await expect(harness.service.resetPassword(rawToken, REPLACEMENT_PASSWORD)).resolves.toEqual({ ok: true });

    const lookup = harness.prisma.passwordResetToken.findUnique.mock.calls[0]![0];
    expect(lookup).toEqual({
      include: { user: { select: { email: true, role: true } } },
      where: { tokenHash: expect.any(String) },
    });
    expect(lookup.where.tokenHash).not.toBe(rawToken);
    expect(harness.transaction.passwordResetToken.updateMany).toHaveBeenCalledWith({
      data: { usedAt: expect.any(Date) },
      where: {
        expiresAt: { gt: expect.any(Date) },
        id: storedToken.id,
        usedAt: null,
      },
    });
    expect(harness.transaction.user.update).toHaveBeenCalledWith({
      data: { passwordHash: "reset-password-hash" },
      where: { id: ADMIN_USER.id },
    });
    expect(harness.transaction.refreshToken.updateMany).toHaveBeenCalledWith({
      data: { revokedAt: expect.any(Date) },
      where: { revokedAt: null, userId: ADMIN_USER.id },
    });
  });

  it("rejects expired or consumed reset tokens without changing the password", async () => {
    const harness = createHarness();
    harness.prisma.passwordResetToken.findUnique.mockResolvedValue({
      expiresAt: new Date(Date.now() - 1_000),
      id: "expired-reset-token-id",
      tokenHash: "expired-reset-hash",
      usedAt: null,
      user: ADMIN_USER,
      userId: ADMIN_USER.id,
    });

    await expect(harness.service.resetPassword("expired-reset-credential", REPLACEMENT_PASSWORD)).rejects.toMatchObject({
      response: {
        code: ERROR_CODE.INVALID_RESET_TOKEN,
        ok: false,
      },
      status: 400,
    });

    expect(harness.users.hashPassword).not.toHaveBeenCalled();
    expect(harness.prisma.$transaction).not.toHaveBeenCalled();
  });

  it("rejects a reset token that has already been consumed", async () => {
    const harness = createHarness();
    harness.prisma.passwordResetToken.findUnique.mockResolvedValue({
      expiresAt: new Date(Date.now() + 60_000),
      id: "consumed-reset-token-id",
      tokenHash: "consumed-reset-hash",
      usedAt: new Date(Date.now() - 1_000),
      user: ADMIN_USER,
      userId: ADMIN_USER.id,
    });

    await expect(harness.service.resetPassword("consumed-reset-credential", REPLACEMENT_PASSWORD)).rejects.toMatchObject({
      response: {
        code: ERROR_CODE.INVALID_RESET_TOKEN,
        ok: false,
      },
      status: 400,
    });

    expect(harness.users.hashPassword).not.toHaveBeenCalled();
    expect(harness.prisma.$transaction).not.toHaveBeenCalled();
  });

  it("does not update the password when atomic reset-token consumption loses a race", async () => {
    const harness = createHarness();
    harness.prisma.passwordResetToken.findUnique.mockResolvedValue({
      expiresAt: new Date(Date.now() + 60_000),
      id: "raced-reset-token-id",
      tokenHash: "raced-reset-hash",
      usedAt: null,
      user: ADMIN_USER,
      userId: ADMIN_USER.id,
    });
    harness.users.hashPassword.mockResolvedValue("raced-password-hash");
    harness.transaction.passwordResetToken.updateMany.mockResolvedValue({ count: 0 });

    await expect(harness.service.resetPassword("raced-reset-credential", REPLACEMENT_PASSWORD)).rejects.toMatchObject({
      response: {
        code: ERROR_CODE.INVALID_RESET_TOKEN,
        ok: false,
      },
      status: 400,
    });

    expect(harness.transaction.user.update).not.toHaveBeenCalled();
    expect(harness.transaction.refreshToken.updateMany).not.toHaveBeenCalled();
    expect(harness.transaction.passwordResetToken.updateMany).toHaveBeenCalledTimes(1);
  });

  it("makes refresh-cookie security environment-aware and aligns its lifetime with the refresh TTL", () => {
    const developmentHarness = createHarness(NODE_ENV.DEVELOPMENT);
    const productionHarness = createHarness(NODE_ENV.PRODUCTION);

    expect(developmentHarness.service.getRefreshCookieOptions()).toEqual({
      httpOnly: true,
      maxAge: 2_592_000_000,
      path: "/api/v1/auth",
      sameSite: "lax",
      secure: false,
    });
    expect(productionHarness.service.getRefreshCookieOptions()).toEqual(expect.objectContaining({ secure: true }));
  });

  it("returns a safe invalid-credentials response for unknown users", async () => {
    const harness = createHarness();
    harness.users.findByEmail.mockResolvedValue(null);

    await expect(harness.service.login("unknown@entrenar.test", "incorrect-password")).rejects.toMatchObject({
      response: {
        code: ERROR_CODE.INVALID_CREDENTIALS,
        message: "Invalid email or password.",
        ok: false,
      },
      status: 401,
    });
    expect(harness.users.verifyPassword).not.toHaveBeenCalled();
  });

  it("rotates a valid refresh token and rejects its later reuse", async () => {
    const harness = createHarness();
    const storedToken = {
      expiresAt: new Date(Date.now() + 60_000),
      id: "refresh-token-id",
      revokedAt: null as Date | null,
      user: { ...ADMIN_USER, role: ROLE.CUSTOMER },
      userId: ADMIN_USER.id,
    };
    harness.prisma.refreshToken.findUnique.mockResolvedValue(storedToken);

    const session = await harness.service.refresh("original-refresh-token");

    expect(harness.transaction.refreshToken.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: storedToken.id,
        revokedAt: null,
      }),
    }));
    expect(harness.transaction.refreshToken.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ userId: ADMIN_USER.id }),
    }));
    expect(session.refreshToken).not.toBe("original-refresh-token");

    storedToken.revokedAt = new Date();

    await expect(harness.service.refresh("original-refresh-token")).rejects.toBeInstanceOf(UnauthorizedException);
    expect(harness.prisma.refreshToken.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ userId: ADMIN_USER.id }),
    }));
  });

  it("denies a customer from an ADMIN-decorated route", () => {
    const reflector = {
      getAllAndOverride: jest.fn().mockReturnValue([ROLE.ADMIN]),
    } as unknown as Reflector;
    const guard = new RolesGuard(reflector);
    const context = createRoleContext(ROLE.CUSTOMER);

    expect(() => guard.canActivate(context)).toThrow("Forbidden");
  });
});

function createHarness(nodeEnv: AppConfig["nodeEnv"] = NODE_ENV.TEST, showcaseMode = false, crmAdminIdentity?: CrmAuthConfig["crmAdminIdentity"]): AuthHarness {
  const users = {
    createCustomer: jest.fn(),
    findByEmail: jest.fn(),
    findPublicById: jest.fn(),
    findById: jest.fn(),
    hashPassword: jest.fn(),
    toPublicUser: jest.fn((user: AuthUser) => ({
      birthDate: user.birthDate instanceof Date ? user.birthDate.toISOString().slice(0, 10) : user.birthDate ?? null,
      dni: user.dni ?? null,
      email: user.email,
      firstName: user.firstName ?? null,
      gender: user.gender ?? null,
      id: user.id,
      lastName: user.lastName ?? null,
      phone: user.phone ?? null,
      role: user.role,
    })),
    verifyPassword: jest.fn(),
  };
  const transaction = {
    passwordResetToken: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    refreshToken: {
      create: jest.fn().mockResolvedValue({ id: "rotated-token-id" }),
      update: jest.fn().mockResolvedValue({ id: "refresh-token-id" }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    user: {
      update: jest.fn().mockResolvedValue(ADMIN_USER),
    },
  };
  const prisma = {
    $transaction: jest.fn(async (operation: (value: typeof transaction) => Promise<unknown>) => operation(transaction)),
    passwordResetToken: {
      create: jest.fn().mockResolvedValue({ id: "password-reset-token-id" }),
      findUnique: jest.fn(),
    },
    refreshToken: {
      create: jest.fn().mockResolvedValue({ id: "refresh-token-id" }),
      findUnique: jest.fn(),
      update: jest.fn().mockResolvedValue({ id: "refresh-token-id" }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const resetDelivery = {
    deliverPasswordReset: jest.fn().mockResolvedValue(undefined),
  };
  const jwt = {
    signAsync: jest.fn().mockResolvedValue("signed-access-token"),
  };
  const config = {
    get: (key: string) => key === "showcaseMode" ? showcaseMode : key === "crmAdminIdentity" ? crmAdminIdentity : undefined,
    getOrThrow: jest.fn((key: keyof AppConfig) => {
      const values: Pick<AppConfig, "jwtAccessTtlSeconds" | "jwtAdminAccessTtlSeconds" | "jwtAdminRefreshTtlSeconds" | "jwtRefreshSecret" | "jwtRefreshTtlSeconds" | "refreshConcurrencyToleranceSeconds"> & { nodeEnv: AppConfig["nodeEnv"] } = {
        jwtAccessTtlSeconds: 900,
         jwtAdminAccessTtlSeconds: 900,
         jwtAdminRefreshTtlSeconds: 1_800,
        jwtRefreshSecret: "refresh-secret-with-at-least-thirty-two-characters",
        jwtRefreshTtlSeconds: 2_592_000,
         refreshConcurrencyToleranceSeconds: 5,
        nodeEnv,
      };

      return values[key as keyof typeof values];
    }),
  };

  return {
    jwt,
    prisma,
    service: new AuthService(
      config as unknown as ConfigService<CrmAuthConfig, true>,
      jwt as unknown as JwtService,
      prisma as unknown as PrismaService,
      users as unknown as UsersService,
      resetDelivery,
    ),
    transaction,
    resetDelivery,
    users,
  };
}

function createRoleContext(role: typeof ROLE.CUSTOMER): ExecutionContext {
  return {
    getArgs: () => [],
    getArgByIndex: () => undefined,
    getClass: () => class TestController {},
    getHandler: () => () => undefined,
    getType: () => "http",
    switchToHttp: () => ({
      getNext: () => undefined,
      getRequest: () => ({ originalUrl: "/api/v1/admin/auth-probe", user: { role } }),
      getResponse: () => undefined,
    }),
    switchToRpc: () => ({ getContext: () => undefined, getData: () => undefined }),
    switchToWs: () => ({ getClient: () => undefined, getData: () => undefined, getPattern: () => undefined }),
  } as unknown as ExecutionContext;
}

interface AuthHarness {
  jwt: {
    signAsync: jest.Mock;
  };
  prisma: {
    $transaction: jest.Mock;
    passwordResetToken: {
      create: jest.Mock;
      findUnique: jest.Mock;
    };
    refreshToken: {
      create: jest.Mock;
      findUnique: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
    };
  };
  service: AuthService;
  transaction: {
    passwordResetToken: {
      updateMany: jest.Mock;
    };
    refreshToken: {
      create: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
    };
    user: {
      update: jest.Mock;
    };
  };
  resetDelivery: {
    deliverPasswordReset: jest.Mock;
  };
  users: {
    createCustomer: jest.Mock;
    findByEmail: jest.Mock;
    findById: jest.Mock;
    findPublicById: jest.Mock;
    hashPassword: jest.Mock;
    toPublicUser: jest.Mock;
    verifyPassword: jest.Mock;
  };
}
