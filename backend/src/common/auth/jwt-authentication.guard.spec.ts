import { ExecutionContext, UnauthorizedException } from "@nestjs/common";
import type { JwtService } from "@nestjs/jwt";
import { Reflector } from "@nestjs/core";

import { JwtAuthenticationGuard } from "./jwt-authentication.guard";
import { OPTIONAL_AUTH_METADATA_KEY } from "./optional-auth.decorator";
import { IS_PUBLIC_KEY } from "./public.decorator";
import { ROLE } from "../guards/roles.guard";
import { RefreshSessionType } from "../../generated/prisma/enums";
import type { ConfigService } from "@nestjs/config";
import type { PrismaService } from "../prisma/prisma.service";
import type { CrmAuthConfig } from "./demo-access";

const ownerEmail = "owner@example.test";
const demoEmails = "demo@example.test";
const admin = { role: ROLE.ADMIN, sessionType: RefreshSessionType.ADMIN, userId: "admin-1" };

describe("JwtAuthenticationGuard", () => {
  it("rejects missing or malformed bearer credentials", async () => {
    const guard = createGuard();

    await expect(guard.canActivate(createContext({}))).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(guard.canActivate(createContext({ headers: { authorization: "Basic token" } }))).rejects.toMatchObject({ status: 401 });
  });

  it("validates the token payload and attaches trusted identity to the request", async () => {
    const jwtService = { verifyAsync: jest.fn().mockResolvedValue({ role: ROLE.ADMIN, sessionType: RefreshSessionType.ADMIN, userId: "admin-1" }) };
    const guard = createGuard(jwtService);
    const request: RequestWithAuthorization = { headers: { authorization: "Bearer access-token" } };

    await expect(guard.canActivate(createContext(request))).resolves.toBe(true);
    expect(request.user).toEqual({ ...admin, adminAccess: "owner" });

    jwtService.verifyAsync.mockResolvedValue({ role: "UNKNOWN", sessionType: RefreshSessionType.ADMIN, userId: "admin-1" });
    await expect(guard.canActivate(createContext({ headers: { authorization: "Bearer invalid-payload" } })))
      .rejects.toBeInstanceOf(UnauthorizedException);
  });

  it("requires the signed claim to match current persisted showcase identity and role", async () => {
    const payload = { ...admin, adminAccess: "owner" };
    const verifyAsync = jest.fn().mockImplementation(() => ({ ...payload }));
    const findUnique = jest.fn()
      .mockResolvedValueOnce({ email: ownerEmail, role: ROLE.ADMIN })
      .mockResolvedValueOnce({ email: demoEmails, role: ROLE.ADMIN })
      .mockResolvedValueOnce({ email: ownerEmail, role: ROLE.CUSTOMER })
      .mockResolvedValueOnce({ email: "unknown@example.test", role: ROLE.ADMIN })
      .mockResolvedValueOnce(null);
    const guard = createGuard({ verifyAsync }, undefined, true, findUnique);
    const request = () => createContext({ headers: { authorization: "Bearer access-token" } });

    await expect(guard.canActivate(request())).resolves.toBe(true);
    for (let index = 0; index < 4; index++) {
      await expect(guard.canActivate(request())).rejects.toBeInstanceOf(UnauthorizedException);
    }
    expect(findUnique).toHaveBeenCalledWith({ where: { id: admin.userId }, select: { email: true, role: true } });
  });

  it("denies claimless tokens in showcase and recognizes an explicitly configured demo claim", async () => {
    const verifyAsync = jest.fn().mockResolvedValueOnce({ ...admin }).mockResolvedValueOnce({ ...admin, adminAccess: "demo" });
    const guard = createGuard({ verifyAsync }, undefined, true, jest.fn().mockResolvedValue({ email: demoEmails, role: ROLE.ADMIN }));
    await expect(guard.canActivate(createContext({ headers: { authorization: "Bearer old" } }))).rejects.toMatchObject({ status: 401 });
    await expect(guard.canActivate(createContext({ headers: { authorization: "Bearer demo" } }))).resolves.toBe(true);
  });

  it("supports public and optional-auth metadata without weakening protected routes", async () => {
    const reflector = {
      getAllAndOverride: jest.fn((key: string) => key === IS_PUBLIC_KEY),
    } as unknown as Reflector;
    const guard = createGuard(undefined, reflector);

    await expect(guard.canActivate(createContext({}))).resolves.toBe(true);

    const optionalReflector = {
      getAllAndOverride: jest.fn((key: string) => key === OPTIONAL_AUTH_METADATA_KEY),
    } as unknown as Reflector;
    const optionalGuard = createGuard(undefined, optionalReflector);
    await expect(optionalGuard.canActivate(createContext({}))).resolves.toBe(true);
  });
});

interface RequestWithAuthorization {
  headers?: { authorization?: string };
  user?: { role: string; userId: string };
}

function createGuard(
  jwtService: Partial<JwtService> = { verifyAsync: jest.fn() },
  reflector = new Reflector(),
  showcaseMode = false,
  findUnique = jest.fn().mockResolvedValue({ email: ownerEmail, role: ROLE.ADMIN }),
): JwtAuthenticationGuard {
  const config = { get: (key: string) => key === "showcaseMode" ? showcaseMode : showcaseMode ? { ownerEmail, demoEmails } : undefined };
  return new JwtAuthenticationGuard(jwtService as JwtService, reflector,
    config as unknown as ConfigService<CrmAuthConfig>, { user: { findUnique } } as unknown as PrismaService);
}

function createContext(request: RequestWithAuthorization = {}): ExecutionContext {
  const normalized = request as RequestWithAuthorization & { headers: { authorization?: string } };
  normalized.headers ??= {};

  return {
    getClass: () => class TestController {},
    getHandler: () => () => undefined,
    switchToHttp: () => ({ getRequest: () => normalized }),
  } as unknown as ExecutionContext;
}
