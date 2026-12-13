export const SECTIONS = Object.freeze([
  { id: 'orders', title: 'Заказы', description: 'Очередь и карточки заказов', required: ['section.orders', 'orders.read'] },
  { id: 'chat', title: 'Чаты', description: 'Переписка рядом с заказами', required: ['section.chat', 'chat.read'] },
  { id: 'bouquets', title: 'Букеты и фото', description: 'Состав, сборка и фотографии', required: ['section.stock', 'bouquets.read'] },
  { id: 'today', title: 'Витрина Today', description: 'Публикация готовых букетов', required: [] },
  { id: 'stock', title: 'Учёт', description: 'Приёмка, наличие и перемещения', required: ['section.stock', 'stock.read'] },
  { id: 'cash', title: 'Касса', description: 'Рабочий день и движение денег', required: ['section.cash', 'cash.read'] },
  { id: 'access', title: 'Сотрудники и доступ', description: 'Назначения в выбранной точке', required: ['section.access', 'access.manage'] },
  { id: 'settings', title: 'Настройки точки', description: 'Тарифы, правила и история изменений', required: ['section.access', 'access.manage'] },
] as const);
export type Section = typeof SECTIONS[number]['id'];
export function routesFor(permissions: readonly string[], today = false) {
  return SECTIONS.filter(route => (route.id !== 'today' || today) && route.required.every(right => permissions.includes(right)));
}
