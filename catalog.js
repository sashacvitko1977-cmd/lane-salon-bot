/**
 * Lane Salon — услуги, мастера, расписание
 * Нежно-розовая эстетика 🌸
 */
module.exports = {
  brand: {
    name: 'Lane Salon',
    emoji: '🌸',
    tagline: 'маникюр · ресницы · забота о красоте',
  },

  schedule: {
    openHour: 10,
    closeHour: 20,
    slotStep: 30, // минут между слотами
    daysAhead: 14,
  },

  categories: [
    { id: 'nails', name: 'Маникюр', icon: '💅' },
    { id: 'lashes', name: 'Ресницы', icon: '👁' },
  ],

  services: [
    {
      id: 'manicure-classic',
      category: 'nails',
      name: 'Классический маникюр',
      price: 1500,
      duration: 60,
      emoji: '💅',
    },
    {
      id: 'manicure-gel',
      category: 'nails',
      name: 'Маникюр + гель-лак',
      price: 2500,
      duration: 90,
      emoji: '💗',
    },
    {
      id: 'manicure-design',
      category: 'nails',
      name: 'Маникюр + дизайн',
      price: 3200,
      duration: 120,
      emoji: '✨',
    },
    {
      id: 'lashes-lamination',
      category: 'lashes',
      name: 'Ламинирование ресниц',
      price: 2800,
      duration: 60,
      emoji: '👁',
    },
    {
      id: 'lashes-2d',
      category: 'lashes',
      name: 'Наращивание 2D',
      price: 3500,
      duration: 120,
      emoji: '🌸',
    },
    {
      id: 'lashes-3d',
      category: 'lashes',
      name: 'Наращивание 3D',
      price: 4200,
      duration: 150,
      emoji: '💫',
    },
  ],

  masters: [
    {
      id: 'm-nails',
      name: 'Мастер маникюра',
      role: 'Nail-мастер',
      serviceIds: ['manicure-classic', 'manicure-gel', 'manicure-design'],
      telegram: 'butik_43',
      emoji: '💅',
    },
    {
      id: 'm-lashes',
      name: 'Мастер ресниц',
      role: 'Лашмейкер',
      serviceIds: ['lashes-lamination', 'lashes-2d', 'lashes-3d'],
      telegram: 'butik_43',
      emoji: '👁',
    },
  ],

  contacts: {
    adminUsername: 'butik_43',
    phone: '', // можно заполнить позже
    address: '', // можно заполнить позже
    hours: 'Ежедневно 10:00 — 20:00',
    note: 'Напишите мастеру в Telegram — ответим с любовью 💕',
  },
};
