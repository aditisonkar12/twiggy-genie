import { notFound } from 'next/navigation';
import { OrderDetail } from '@/components/orders/order-detail';

export const metadata = { title: 'Order · Twiggy Genie' };

export default async function OrderPage({ params }: { params: Promise<{ orderId: string }> }) {
  const { orderId } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(orderId)) notFound();
  return <OrderDetail orderId={orderId} />;
}
