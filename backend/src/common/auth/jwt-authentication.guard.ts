import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { JwtService } from "@nestjs/jwt";
import { Reflector } from "@nestjs/core";

import { ERROR_CODE } from "../errors/api-error.response";
import { RefreshSessionType } from "../../generated/prisma/enums";
import { ROLE, type Role } from "../guards/roles.guard";
import { ADMIN_ACCESS, resolveAdminAccess, type AdminAccess, type CrmAuthConfig } from "./demo-access";
import { PrismaService } from "../prisma/prisma.service";
import { OPTIONAL_AUTH_METADATA_KEY } from "./optional-auth.decorator";
import { IS_PUBLIC_KEY } from "./public.decorator";

export interface AccessTokenPayload {
  adminAccess?: AdminAccess;
  role: Role;
  sessionType: RefreshSessionType;
  userId: string;
}

interface RequestWithAuthorization {
  headers: {
    authorization?: string;
  };
  user?: AccessTokenPayload;
}

@Injectable()
export class JwtAuthenticationGuard implements CanActivate {
  constructor(
    private readonly jwtService: JwtService,
    private readonly reflector: Reflector,
    private readonly config: ConfigService<CrmAuthConfig>,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    const isOptional = this.reflector.getAllAndOverride<boolean>(OPTIONAL_AUTH_METADATA_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (isPublic) {
      return true;
    }

    const request = context.switchToHttp().getRequest<RequestWithAuthorization>();
    const token = this.extractBearerToken(request.headers.authorization);

    if (!token && isOptional) {
      return true;
    }

    if (!token) {
      throw this.unauthorized();
    }

    try {
      const payload = await this.jwtService.verifyAsync<AccessTokenPayload>(token);

      if (!this.isAccessTokenPayload(payload)) {
        throw this.unauthorized();
      }

      if (payload.role === ROLE.ADMIN) {
        const showcaseMode = this.config.get("showcaseMode", { infer: true });
        const user = await this.prisma.user.findUnique({
          select: { email: true, role: true },
          where: { id: payload.userId },
        });
        const identity = this.config.get("crmAdminIdentity", { infer: true });
        const access = user?.role === ROLE.ADMIN ? resolveAdminAccess(user.email, showcaseMode, identity) : undefined;
        const legacyOwner = showcaseMode === false && payload.adminAccess === undefined && access === ADMIN_ACCESS.OWNER;
        if (!access || (payload.adminAccess !== access && !legacyOwner)) {
          throw this.unauthorized();
        }
        payload.adminAccess = access;
      }

      request.user = payload;
      return true;
    } catch {
      throw this.unauthorized();
    }
  }

  private extractBearerToken(authorization: string | undefined): string | undefined {
    const [scheme, token] = authorization?.split(" ") ?? [];

    return scheme === "Bearer" && token ? token : undefined;
  }

  private isAccessTokenPayload(payload: AccessTokenPayload): boolean {
    return (
      (payload.adminAccess === undefined || payload.adminAccess === ADMIN_ACCESS.OWNER || payload.adminAccess === ADMIN_ACCESS.DEMO) &&
      typeof payload.userId === "string" &&
      (payload.role === ROLE.ADMIN || payload.role === ROLE.CUSTOMER) &&
      (payload.sessionType === RefreshSessionType.ADMIN || payload.sessionType === RefreshSessionType.CUSTOMER) &&
      ((payload.role === ROLE.ADMIN && payload.sessionType === RefreshSessionType.ADMIN) ||
        (payload.role === ROLE.CUSTOMER && payload.sessionType === RefreshSessionType.CUSTOMER))
    );
  }

  private unauthorized(): UnauthorizedException {
    return new UnauthorizedException({
      code: ERROR_CODE.UNAUTHORIZED,
      message: "Unauthorized.",
      ok: false,
    });
  }
}

export { JwtAuthenticationGuard as JwtAuthGuard };
