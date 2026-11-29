import 'models/models.dart';

/// In-app sample data so the UI runs before the backend exists
/// (AppConfig.useMockData). Replace with live API responses later.
class MockData {
  static final events = <EventModel>[
    EventModel(
      id: '1',
      slug: 'neon-nights',
      title: 'Neon Nights — Live DJ Festival',
      description:
          'A full-night electronic music festival with international headliners, '
          'immersive light shows and food trucks. Gates open at 6 PM.',
      imageUrl: 'https://picsum.photos/seed/neon/800/600',
      venueName: 'Riverside Grounds',
      city: 'Ahmedabad',
      priceFrom: 79900,
      date: DateTime.now().add(const Duration(days: 7)),
      genre: 'Music',
      gallery: [
        'https://picsum.photos/seed/neon1/600/400',
        'https://picsum.photos/seed/neon2/600/400',
      ],
      hasSeatMap: false,
      tiers: [
        TierModel(id: 't1a', name: 'Early Bird', pricePaise: 79900, remaining: 50),
        TierModel(id: 't1b', name: 'General', pricePaise: 99900, remaining: 200),
        TierModel(id: 't1c', name: 'VIP', type: 'vip', pricePaise: 249900, remaining: 20),
      ],
    ),
    EventModel(
      id: '2',
      slug: 'standup-central',
      title: 'Standup Central — Comedy Showcase',
      description:
          'Five of the country\'s sharpest comics across two hours of brand-new '
          'material. 18+. Reserved seating.',
      imageUrl: 'https://picsum.photos/seed/comedy/800/600',
      venueName: 'The Laugh House',
      city: 'Ahmedabad',
      priceFrom: 49900,
      date: DateTime.now().add(const Duration(days: 3)),
      genre: 'Comedy',
      gallery: const [],
      hasSeatMap: true,
      durationMinutes: 120,
      ageLimit: '18+',
      schedule: const [
        ScheduleItem('8:00 PM', 'Doors and warm-up', 'Your host sets the room'),
        ScheduleItem('8:20 PM', 'Three new voices', 'Ten minutes each'),
        ScheduleItem('9:00 PM', 'Interval', 'Bar open in the foyer'),
        ScheduleItem('9:20 PM', 'Headline set', 'Forty minutes of all-new material'),
      ],
      tiers: [
        TierModel(id: 't2a', name: 'Silver', pricePaise: 49900, remaining: 80),
        TierModel(id: 't2b', name: 'Gold', pricePaise: 79900, remaining: 40),
      ],
    ),
    EventModel(
      id: '3',
      slug: 'citadel-arena-tour',
      title: 'Citadel Arena Tour',
      description:
          'The arena rock experience returns. One night only, all ages, '
          'standing + tiered seating.',
      imageUrl: 'https://picsum.photos/seed/arena/800/600',
      venueName: 'Citadel Arena',
      city: 'Mumbai',
      priceFrom: 149900,
      date: DateTime.now().add(const Duration(days: 14)),
      genre: 'Music',
      gallery: const [],
      hasSeatMap: true,
      tiers: [
        TierModel(id: 't3a', name: 'Standing', pricePaise: 149900, remaining: 500),
        TierModel(id: 't3b', name: 'Tier 1', pricePaise: 299900, remaining: 100),
      ],
    ),
  ];

  /// Tickets a friend sent that wait for a tap on Claim (demo).
  static final waiting = <TransferModel>[
    TransferModel(
      id: 'TR-DEMO-1', direction: 'received', status: 'pending', quantity: 2, eventTitle: 'Standup Central: Open Mic',
      startDate: DateTime.now().add(const Duration(days: 9)), method: 'phone', counterpart: 'Kabir Mehta', fromName: 'Kabir',
      venueName: 'The Box, Ahmedabad', tierName: 'Front Row', canClaim: true, eventId: 'e2',
    ),
  ];

  static final tickets = <TicketModel>[
    TicketModel(
      id: 'TKT-0001',
      eventTitle: 'Neon Nights — Live DJ Festival',
      venueName: 'Riverside Grounds',
      qrPayload: 'EVENTA|TKT-0001|demo',
      status: 'active',
      date: DateTime.now().add(const Duration(days: 7)),
      quantity: 2,
      tierName: 'Early Bird',
      bookingCode: 'GP-9R2T-77LC',
      paidPaise: 164594,
    ),
    TicketModel(
      id: 'TKT-0002',
      eventTitle: 'Standup Central — Comedy Showcase',
      venueName: 'The Laugh House',
      qrPayload: 'EVENTA|TKT-0002|demo',
      status: 'active',
      date: DateTime.now().add(const Duration(days: 3)),
      quantity: 1,
      tierName: 'Gold',
      seatLabel: 'Gold · Row D Seat 4 · Gate 1',
      bookingCode: 'GP-4K8M-21QX',
      paidPaise: 82297,
    ),
  ];

  /// Launch: Ahmedabad only.
  static const cities = ['Ahmedabad'];


  static final promos = <PromoModel>[
    PromoModel(code: 'FIRST50', summary: '50% off up to ₹200 on orders above ₹500'),
  ];

  static final vouchers = <VoucherModel>[
    VoucherModel(
      id: 'VCH-100', voucherRef: 'GV-DEMO2K4F', brandName: 'Volt Energy', displayLabel: 'Free energy drink', accentColor: '#16A34A',
      quantity: 2, remainingCount: 2, canSplit: true, canRedeem: true, complimentary: true, daysRemaining: 7,
      validUntil: DateTime.now().add(const Duration(days: 7)),
      qrPayload: 'GV1.demo', redemptionInstructions: 'Show the QR at the counter.',
    ),
  ];

  static final notifications = <NotificationModel>[
    NotificationModel(
      id: 'n1',
      title: 'Your booking is confirmed',
      body: 'Neon Nights — your 2 tickets are ready. Tap to view.',
      type: 'ticket',
      createdAt: DateTime.now().subtract(const Duration(hours: 2)),
    ),
    NotificationModel(
      id: 'n2',
      title: 'Event starting soon',
      body: 'Standup Central begins in 3 days. Get ready!',
      type: 'event',
      isRead: true,
      createdAt: DateTime.now().subtract(const Duration(days: 1)),
    ),
    NotificationModel(
      id: 'n3',
      title: 'You earned a voucher',
      body: 'A ₹200 welcome voucher has been added to your wallet.',
      type: 'voucher',
      createdAt: DateTime.now().subtract(const Duration(days: 2)),
    ),
  ];

  /// Seat map by event id (only for seated events).
  static final Map<String, List<SeatSectionModel>> seatMaps = {
    '2': [
      SeatSectionModel(
        id: 's-gold',
        name: 'Gold',
        pricePaise: 79900,
        rows: 4,
        cols: 8,
        booked: {'0-2', '0-3', '1-5', '2-0'},
        rowLabels: const ['A', 'B', 'C', 'D'],
        accessible: const {'0-0', '0-7'},
        gate: 'Gate 1',
      ),
      SeatSectionModel(
        id: 's-silver',
        name: 'Silver',
        pricePaise: 49900,
        rows: 5,
        cols: 10,
        booked: {'3-4', '4-9', '2-2', '0-0'},
        rowLabels: const ['E', 'F', 'G', 'H', 'I'],
        gaps: {for (var r = 0; r < 5; r++) '$r-5'},
        gate: 'Gate 2',
      ),
      SeatSectionModel(
        id: 'a-standing',
        name: 'Standing (back)',
        kind: 'standing',
        pricePaise: 29900,
        rows: 0,
        cols: 0,
        capacity: 40,
        remaining: 40,
        gate: 'Gate 2',
      ),
    ],
    '3': [
      SeatSectionModel(
        id: 's-tier1',
        name: 'Tier 1',
        pricePaise: 299900,
        rows: 3,
        cols: 10,
        booked: {'0-1', '1-1', '2-8'},
      ),
    ],
  };
}
