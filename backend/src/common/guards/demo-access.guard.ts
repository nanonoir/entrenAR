import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from "@nestjs/common";
import { Reflector } from "@nestjs/core";

import { ADMIN_ACCESS, DEMO_READ_METADATA_KEY, type AdminAccess } from "../auth/demo-access";
import { ROLE, type Role } from "./roles.guard";

interface RequestWithActor {
  method: string;
  user?: { adminAccess?: AdminAccess; role?: Role };
}

/**
 * Global deny-by-default policy for restricted (demo) administrators.
 * Runs after JwtAuthenticationGuard and RolesGuard; owners, customers and
 * unauthenticated/public requests are unaffected.
 */
@Injectable()
export class DemoAccessGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<RequestWithActor>();
    const user = request.user;

    if (user?.role !== ROLE.ADMIN || user.adminAccess === ADMIN_ACCESS.OWNER) {
      return true;
    }

    if (user.adminAccess === ADMIN_ACCESS.DEMO &&
        request.method === "GET" &&
        this.reflector.get<boolean>(DEMO_READ_METADATA_KEY, context.getHandler()) === true) {
      return true;
    }

    throw new ForbiddenException({
      code: "DEMO_RESTRICTED",
      message: "This action is not available in the demonstration account.",
      ok: false,
    });
  }
}
