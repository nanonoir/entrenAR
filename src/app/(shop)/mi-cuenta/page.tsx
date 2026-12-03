import { AccountDashboard } from "@/components/shop/account/AccountDashboard";
import { Container } from "@/components/ui/Container";
import { EmptyState } from "@/components/ui/EmptyState";
import { getAccountRepository } from "@/lib/api/account/account.repository";
import { ACCOUNT_UNAVAILABLE_MESSAGE, isStorefrontReadOnly } from "@/lib/storefront-mode";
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
  if (isStorefrontReadOnly()) {
    return (
      <Container className="py-12" size="wide">
        <EmptyState description="Podés seguir explorando el catálogo." title={ACCOUNT_UNAVAILABLE_MESSAGE} />
      </Container>
    );
  }

  const orders = await loadInitialAccountOrders();

  return <AccountDashboard orders={orders} />;
}
