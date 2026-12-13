export function fixtures(seed = 's00-v1') {
  return {
    seed, now: '2026-09-26T09:00:00.000Z',
    tenants: ['test-a', 'test-b'].map((id) => ({ id, stores: [{ id: `${id}-store` }, { id: `${id}-warehouse` }] })),
    employees: [{ id: 'staff-a', role: 'florist' }, { id: 'staff-b', role: 'florist' }, { id: 'staff-c', role: 'manager-no-cash' }],
    customer: { id: 'synthetic-client', name: 'Учебный заказчик', telegramPeer: 'synthetic-peer', phone: null },
    lots: [{ id: 'old', roses: 10, retailMinor: '30000', purchaseMinor: null }, { id: 'new', roses: 10, retailMinor: '40000', purchaseMinor: null }],
    intake: [{ id: 'roses', sent: 25, good: 24, bad: 1 }, { id: 'tulips', sent: 10, good: 10, bad: 0 }],
    cash: { opening: '470000', received: '250000', expense: '40000', refund: '20000', salaryPaid: '300000', expected: '360000' },
    fulfillment: { total: 40, store: 20, warehouse: 20 },
  };
}
