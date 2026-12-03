import { Controller, Get, HttpStatus, Query, Req, UseGuards } from "@nestjs/common";
import {
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiOperation,
  ApiQuery,
  ApiResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from "@nestjs/swagger";

import type { Request } from "express";

import { DemoRead } from "../../common/auth/demo-access";
import { JwtAuthGuard, type AccessTokenPayload } from "../../common/auth/jwt-authentication.guard";
import { dataScopeFor } from "../crm-showcase/demo-scope";
import { ApiErrorResponseDto } from "../../common/errors/api-error-response.dto";
import { RolesGuard } from "../../common/guards/roles.guard";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe";
import { Role } from "../../generated/prisma/enums";
import { Roles } from "../auth/decorators/roles.decorator";
import {
  StatisticsCouponsResponseDto,
  StatisticsCustomersResponseDto,
  StatisticsOverviewResponseDto,
  StatisticsProductsResponseDto,
  StatisticsQueryDto,
  StatisticsSalesResponseDto,
} from "./dto/statistics-openapi.dto";
import { StatisticsQuerySchema, type StatisticsQuery } from "./statistics.schemas";
import { StatisticsService } from "./statistics.service";

interface RequestWithAuthenticatedUser extends Request { user: AccessTokenPayload; }

@ApiTags("Admin Statistics")
@ApiBearerAuth("access-token")
@ApiUnauthorizedResponse({ description: "UNAUTHORIZED", type: ApiErrorResponseDto })
@ApiForbiddenResponse({ description: "FORBIDDEN", type: ApiErrorResponseDto })
@ApiResponse({ description: "VALIDATION_ERROR", status: HttpStatus.BAD_REQUEST, type: ApiErrorResponseDto })
@Controller("admin/statistics")
@Roles(Role.ADMIN)
@UseGuards(JwtAuthGuard, RolesGuard)
export class AdminStatisticsController {
  constructor(private readonly statisticsService: StatisticsService) {}

  // Every read below is also available to the demo administrator, but only over synthetic CRM-DEMO data.
  @Get("overview")
  @DemoRead()
  @ApiOperation({ summary: "Get overview statistics for administration" })
  @ApiQuery({ type: StatisticsQueryDto, required: false })
  @ApiOkResponse({ type: StatisticsOverviewResponseDto })
  getOverview(@Query(new ZodValidationPipe(StatisticsQuerySchema)) query: StatisticsQuery, @Req() request: RequestWithAuthenticatedUser) {
    return this.statisticsService.getOverview(query, dataScopeFor(request.user.adminAccess));
  }

  @Get("sales")
  @DemoRead()
  @ApiOperation({ summary: "Get sales statistics for administration" })
  @ApiQuery({ type: StatisticsQueryDto, required: false })
  @ApiOkResponse({ type: StatisticsSalesResponseDto })
  getSales(@Query(new ZodValidationPipe(StatisticsQuerySchema)) query: StatisticsQuery, @Req() request: RequestWithAuthenticatedUser) {
    return this.statisticsService.getSales(query, dataScopeFor(request.user.adminAccess));
  }

  @Get("products")
  @DemoRead()
  @ApiOperation({ summary: "Get product statistics for administration" })
  @ApiQuery({ type: StatisticsQueryDto, required: false })
  @ApiOkResponse({ type: StatisticsProductsResponseDto })
  getProducts(@Query(new ZodValidationPipe(StatisticsQuerySchema)) query: StatisticsQuery, @Req() request: RequestWithAuthenticatedUser) {
    return this.statisticsService.getProducts(query, dataScopeFor(request.user.adminAccess));
  }

  @Get("customers")
  @DemoRead()
  @ApiOperation({ summary: "Get customer statistics for administration" })
  @ApiQuery({ type: StatisticsQueryDto, required: false })
  @ApiOkResponse({ type: StatisticsCustomersResponseDto })
  getCustomers(@Query(new ZodValidationPipe(StatisticsQuerySchema)) query: StatisticsQuery, @Req() request: RequestWithAuthenticatedUser) {
    return this.statisticsService.getCustomers(query, dataScopeFor(request.user.adminAccess));
  }

  @Get("coupons")
  @DemoRead()
  @ApiOperation({ summary: "Get coupon statistics for administration" })
  @ApiQuery({ type: StatisticsQueryDto, required: false })
  @ApiOkResponse({ type: StatisticsCouponsResponseDto })
  getCoupons(@Query(new ZodValidationPipe(StatisticsQuerySchema)) query: StatisticsQuery, @Req() request: RequestWithAuthenticatedUser) {
    return this.statisticsService.getCoupons(query, dataScopeFor(request.user.adminAccess));
  }
}
