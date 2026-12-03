import { Suspense } from "react";
import {
  AccountDashboardClient,
  AccountDashboardFallback,
} from "@/components/shop/account/AccountDashboardClient";
import type { AccountOrder } from "@/types/account";

type AccountDashboardProps = {
  orders: AccountOrder[];
};

export function AccountDashboard({ orders }: AccountDashboardProps) {
  return (
    <Suspense fallback={<AccountDashboardFallback />}>
      <AccountDashboardClient orders={orders} />
    </Suspense>
  );
}
