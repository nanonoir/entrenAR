import { AccountDashboard } from "@/components/shop/account/AccountDashboard";
import { getAccountRepository } from "@/lib/api/account/account.repository";
import type { AccountOrder } from "@/types/account";

async function loadInitialAccountOrders(): Promise<AccountOrder[]> {
  try {
    return await getAccountRepository().listOrders({ limit: 100 });
  } catch {
    // The browser authenticates the account after this server component renders.
    return [];
  }
}

export default async function AccountPage() {
  const orders = await loadInitialAccountOrders();

  return <AccountDashboard orders={orders} />;
}
