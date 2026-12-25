import DeliveryDetail from "@/components/delivery-detail";
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  return <DeliveryDetail id={(await params).id} />;
}
