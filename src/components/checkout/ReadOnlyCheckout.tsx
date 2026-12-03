import { Container } from "@/components/ui/Container";
import { EmptyState } from "@/components/ui/EmptyState";
import { LinkButton } from "@/components/ui/LinkButton";
import { PURCHASES_DISABLED_MESSAGE } from "@/lib/storefront-mode";

export function ReadOnlyCheckout() {
  return (
    <Container className="py-10" size="wide">
      <EmptyState
        action={<LinkButton href="/" variant="secondary">Volver al catA�logo</LinkButton>}
        description="Por el momento no es posible iniciar ni consultar pagos. PodA�s seguir explorando el catA�logo."
        title={PURCHASES_DISABLED_MESSAGE}
      />
    </Container>
  );
}
