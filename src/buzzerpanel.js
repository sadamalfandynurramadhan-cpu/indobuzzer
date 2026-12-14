/**
 * BuzzerPanel API v2 Client
 * Dokumentasi: https://buzzerpanel.id/api/v2
 * HTTP Method: POST (x-www-form-urlencoded / JSON)
 * Batas: 3.000 request/menit, 600 order/menit
 */
class BuzzerPanelClient {
  constructor({ apiUrl, apiKey }) {
    this.apiUrl = apiUrl || 'https://buzzerpanel.id/api/v2';
    this.apiKey = apiKey;
  }

  async request(action, params = {}, headersExtra = {}) {
    if (!this.apiKey) {
      throw new Error('BUZZERPANEL_API_KEY belum dikonfigurasi di .env');
    }

    const body = new URLSearchParams({
      key: this.apiKey,
      action,
    });

    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') {
        body.append(k, String(v));
      }
    }

    const res = await fetch(this.apiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        ...headersExtra,
      },
      body,
    });

    if (res.status === 429) {
      throw new Error('Melewati batas request BuzzerPanel (HTTP 429). Coba lagi sebentar.');
    }
    if (res.status === 503) {
      throw new Error('Sistem BuzzerPanel sedang maintenance (HTTP 503).');
    }

    const data = await res.json();
    if (data && data.error) {
      throw new Error(data.error);
    }
    return data;
  }

  /** action=balance -> { balance, currency } */
  getBalance() {
    return this.request('balance');
  }

  /** action=services -> Array layanan aktif */
  getServices() {
    return this.request('services');
  }

  /**
   * action=add -> { order }
   * Mendukung seluruh parameter tipe layanan + idempotency_key
   */
  createOrder(orderParams) {
    const {
      service,
      link,
      quantity,
      idempotency_key,
      comments,
      usernames,
      username,
      hashtags,
      keywords,
      media,
      groups,
      answer_number,
      country,
      device,
      type_of_traffic,
      google_keyword,
      referring_url,
    } = orderParams;

    const headers = {};
    if (idempotency_key) {
      headers['X-Idempotency-Key'] = idempotency_key;
    }

    return this.request(
      'add',
      {
        service,
        link,
        quantity,
        idempotency_key,
        comments,
        usernames,
        username,
        hashtags,
        keywords,
        media,
        groups,
        answer_number,
        country,
        device,
        type_of_traffic,
        google_keyword,
        referring_url,
      },
      headers
    );
  }

  /** action=status (1 order) */
  getOrderStatus(orderId) {
    return this.request('status', { order: orderId });
  }

  /** action=status (maks 100 order dipisah koma) */
  getBatchOrderStatus(orderIds = []) {
    return this.request('status', { orders: orderIds.slice(0, 100).join(',') });
  }

  /** action=refill */
  requestRefill(orderId) {
    return this.request('refill', { order: orderId });
  }

  /** action=refill_status */
  getRefillStatus(refillId) {
    return this.request('refill_status', { refill: refillId });
  }

  /** action=cancel (maks 100 order) */
  cancelOrders(orderIds = []) {
    const ids = Array.isArray(orderIds) ? orderIds.slice(0, 100).join(',') : String(orderIds);
    return this.request('cancel', { orders: ids });
  }
}

module.exports = { BuzzerPanelClient };
