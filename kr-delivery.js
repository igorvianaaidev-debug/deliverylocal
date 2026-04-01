const CONFIG = {
  DELIVERY_FEE: 5.00,
  WHATSAPP_NUMBER: '32999771670',
  STORE_NAME: 'Parada Obrigatória'
};

let state = {
  products: [], categories: [], orders: [],
  couriers: [],
  cart: [],
  currentFilter: 'todos', currentSearch: '',
  drawerProduct: null, drawerQty: 1,
  editingProductId: null,
  selectedOrderKey: null,
  selectedOrderReturnPage: 'pageOrders',
  adminTrackingOrderKey: null,
  adminTrackingWatchId: null,
  lastAdminLivePosition: null,
  lastTrackingSentPosition: null,
  lastTrackingSentAt: 0,
  adminTrackingError: '',
  adminTrackingSending: false,
  adminCourierFilterId: '',
  orderTrackingSubscriptions: {},
  orderDetailsMap: null,
  adminTrackingMap: null,
  location: '',
  locationDraft: '',
  geolocationTried: false,
  authUser: null, authMode: 'login', authLoading: false,
  financialStartDate: '',
  financialEndDate: '',
  closedOrders: new Set(),
  remoteRetryAt: 0,
  remoteLastErrorLogAt: 0
};
let ordersSyncTimer = null;
let authStateSubscription = null;

const ADMIN_EMAILS = ['igor.vianaaidev@gmail.com'];
const ORDER_STATUS_LABELS = {
  pending: 'Pendente',
  accepted: 'Aceito',
  preparing: 'Preparando',
  in_route: 'A caminho',
  delivered: 'Entregue',
  cancelled: 'Cancelado'
};
const DEFAULT_TRACKING_POSITION = { lat: -21.5403, lng: -42.4721 }; // Recreio-MG (fallback visual)
const TRACKING_MAX_ACCEPTABLE_ACCURACY_M = 150;
const TRACKING_MAX_DISPLAY_ACCURACY_M = 200;
const TRACKING_MIN_DISTANCE_M = 8;
const TRACKING_MAX_INTERVAL_MS = 10000;
const ORDER_STATUS_SEQUENCE = ['pending', 'accepted', 'preparing', 'in_route', 'delivered', 'cancelled'];

function normalizeOrderStatus(status) {
  const key = normalizeText(String(status || '')).replace(/\s+/g, '_');
  if (!key) return 'pending';
  const mapped = {
    pendente: 'pending',
    pending: 'pending',
    aceito: 'accepted',
    accepted: 'accepted',
    em_preparo: 'preparing',
    preparando: 'preparing',
    preparing: 'preparing',
    saiu_para_entrega: 'in_route',
    em_rota: 'in_route',
    in_route: 'in_route',
    entregue: 'delivered',
    delivered: 'delivered',
    cancelado: 'cancelled',
    cancelled: 'cancelled'
  };
  return mapped[key] || 'pending';
}

function getOrderStatusLabel(status) {
  return ORDER_STATUS_LABELS[normalizeOrderStatus(status)] || String(status || '').replace(/_/g, ' ');
}

async function getGeolocationPermissionState() {
  if (!navigator.permissions || !navigator.permissions.query) return 'unknown';
  try {
    const result = await navigator.permissions.query({ name: 'geolocation' });
    return result && result.state ? result.state : 'unknown';
  } catch (_err) {
    return 'unknown';
  }
}

function shouldBackoffRemoteRequests() {
  return Date.now() < Number(state.remoteRetryAt || 0);
}

function clearRemoteBackoff() {
  state.remoteRetryAt = 0;
}

function registerRemoteFailure(context, err) {
  const now = Date.now();
  const lastLogAt = Number(state.remoteLastErrorLogAt || 0);
  state.remoteRetryAt = now + 30000;
  if ((now - lastLogAt) < 15000) return;
  state.remoteLastErrorLogAt = now;
  console.error('Falha ao sincronizar ' + context + ' no Supabase:', err);
}

function normalizeSupabaseUrl(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:') return '';
    if (!parsed.hostname.endsWith('.supabase.co')) return '';
    return parsed.origin;
  } catch (_err) {
    return '';
  }
}

function initRemoteClient() {
  try {
    if (!window.supabase || !window.KR_SUPABASE_CONFIG) return null;
    const primaryUrl = normalizeSupabaseUrl(window.KR_SUPABASE_CONFIG.URL);
    const fallbackUrl = normalizeSupabaseUrl(window.KR_SUPABASE_CONFIG.FALLBACK_URL);
    const url = primaryUrl || fallbackUrl;
    const anon = String(window.KR_SUPABASE_CONFIG.ANON_KEY || '').trim();
    if (!url || !anon) return null;
    // Nunca permitir service_role no frontend.
    if (anon.startsWith('sb_secret_')) {
      console.error('Chave service_role detectada no frontend. Use apenas anon/public key.');
      return null;
    }
    // Compatibilidade com formato JWT antigo.
    const parts = anon.split('.');
    if (parts.length === 3) {
      try {
        const payload = JSON.parse(atob(parts[1]));
        if (payload && payload.role === 'service_role') {
          console.error('JWT service_role detectado no frontend. Use apenas anon/public key.');
          return null;
        }
      } catch (_err) {}
    }
    if (!window.__krSupabaseClient || window.__krSupabaseClientUrl !== url) {
      window.__krSupabaseClient = window.supabase.createClient(url, anon);
      window.__krSupabaseClientUrl = url;
    }
    return window.__krSupabaseClient;
  } catch (_err) {
    return null;
  }
}

function toIsoString(value) {
  if (!value) return null;
  if (typeof value === 'string') return value;
  if (value.toDate && typeof value.toDate === 'function') {
    try {
      return value.toDate().toISOString();
    } catch (_err) {
      return null;
    }
  }
  if (value instanceof Date) return value.toISOString();
  return null;
}

function parseNullableNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function sanitizeAddressText(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  // Remove complemento longo de geocoding aproximado para nao poluir o endereco.
  return text
    .replace(/\(\s*localizacao aproximada:[^)]+\)/i, '')
    .replace(/\(\s*regiao geografica[^)]+\)/i, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+,/g, ',')
    .trim();
}

function formatDateTime(value) {
  const iso = toIsoString(value);
  if (!iso) return '--';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '--';
  return dt.toLocaleString('pt-BR');
}

function getTrackingFromOrder(order) {
  const tracking = order && order.deliveryTracking && typeof order.deliveryTracking === 'object' ? order.deliveryTracking : {};
  const parsedAccuracy = parseNullableNumber(tracking.accuracy);
  const normalized = normalizeTrackingCoordinates(
    parseNullableNumber(tracking.lat),
    parseNullableNumber(tracking.lng)
  );
  return {
    active: !!tracking.active,
    startedBy: tracking.startedBy || null,
    lat: normalized.lat,
    lng: normalized.lng,
    accuracy: parsedAccuracy,
    heading: parseNullableNumber(tracking.heading),
    speed: parseNullableNumber(tracking.speed),
    updatedAt: tracking.updatedAt || null
  };
}

function normalizeTrackingCoordinates(latRaw, lngRaw) {
  const lat = Number.isFinite(latRaw) ? latRaw : null;
  const lng = Number.isFinite(lngRaw) ? lngRaw : null;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return { lat: null, lng: null };
  if (Math.abs(lat) < 0.000001 && Math.abs(lng) < 0.000001) return { lat: null, lng: null };

  const inValidRange = Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
  if (!inValidRange) return { lat: null, lng: null };

  // Heuristica para Brasil: lat ~ [-35, 6], lng ~ [-75, -30]
  const looksBrazil = lat >= -35 && lat <= 6 && lng >= -75 && lng <= -30;
  if (looksBrazil) return { lat, lng };

  const swappedLat = lng;
  const swappedLng = lat;
  const swappedLooksBrazil = swappedLat >= -35 && swappedLat <= 6 && swappedLng >= -75 && swappedLng <= -30;
  if (swappedLooksBrazil) return { lat: swappedLat, lng: swappedLng };

  return { lat, lng };
}

function calculateDistanceMeters(a, b) {
  if (!a || !b) return Number.POSITIVE_INFINITY;
  if (!Number.isFinite(a.lat) || !Number.isFinite(a.lng) || !Number.isFinite(b.lat) || !Number.isFinite(b.lng)) {
    return Number.POSITIVE_INFINITY;
  }
  const toRad = (v) => (v * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const x = Math.sin(dLat / 2) * Math.sin(dLat / 2)
    + Math.sin(dLng / 2) * Math.sin(dLng / 2) * Math.cos(lat1) * Math.cos(lat2);
  const y = 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
  return R * y;
}

function shouldSendTrackingUpdate(nextPos) {
  const now = Date.now();
  const lastAt = Number(state.lastTrackingSentAt || 0);
  const lastPos = state.lastTrackingSentPosition;
  if (!lastPos || !lastAt) return true;
  const elapsed = now - lastAt;
  if (elapsed >= TRACKING_MAX_INTERVAL_MS) return true;
  const distance = calculateDistanceMeters(lastPos, nextPos);
  return distance >= TRACKING_MIN_DISTANCE_M;
}

function normalizeTrackingRow(row) {
  if (!row || typeof row !== 'object') {
    return {
      active: false,
      startedBy: null,
      lat: null,
      lng: null,
      accuracy: null,
      heading: null,
      speed: null,
      updatedAt: null
    };
  }
  const parsedAccuracy = parseNullableNumber(row.accuracy);
  const normalized = normalizeTrackingCoordinates(
    parseNullableNumber(row.lat),
    parseNullableNumber(row.lng)
  );
  return {
    active: !!row.active,
    startedBy: row.started_by || null,
    lat: normalized.lat,
    lng: normalized.lng,
    accuracy: parsedAccuracy,
    heading: parseNullableNumber(row.heading),
    speed: parseNullableNumber(row.speed),
    updatedAt: row.updated_at || null
  };
}

async function fetchTrackingRowsByOrderIds(orderIds = []) {
  return new Map();
}

function buildStatusTimestampPatch(status) {
  const normalized = normalizeOrderStatus(status);
  const patch = {};
  if (normalized === 'accepted') patch.accepted_at = new Date().toISOString();
  if (normalized === 'preparing') patch.preparing_at = new Date().toISOString();
  if (normalized === 'in_route') patch.in_route_at = new Date().toISOString();
  if (normalized === 'delivered') patch.delivered_at = new Date().toISOString();
  return patch;
}

function parseMoneyValue(value) {
  if (!value) return null;
  const cleaned = String(value).replace(/[^\d,.-]/g, '').replace(',', '.').trim();
  if (!cleaned) return null;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : null;
}

function resolveProductImageByName(name, currentImage = '') {
  const normalizedName = normalizeText(String(name || ''));
  const hasCurrentImage = String(currentImage || '').trim();
  if (hasCurrentImage) return hasCurrentImage;
  const isHeinekenLong =
    normalizedName.includes('heineken') &&
    (normalizedName.includes('long neck') || normalizedName.includes('longneck') || normalizedName.includes('long'));
  if (isHeinekenLong) {
    return 'imagem/bebida/heinekenLongNeck.png';
  }
  return '';
}

const ICONS = {
  user: '\u{1F464}',
  beers: '\u{1F37A}',
  wines: '\u{1F377}',
  spirits: '\u{1F943}',
  sparkling: '\u{1F37E}',
  energy: '\u{26A1}',
  soft: '\u{1F4A7}',
  soda: '\u{1F964}',
  juice: '\u{1F9C3}',
  burger: '\u{1F354}',
  fries: '\u{1F35F}',
  combo: '\u{1F37D}'
};

function normalizeText(str = '') {
  return String(str)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();
}

function getAuthEmail() {
  return normalizeText(state.authUser && state.authUser.email ? state.authUser.email : '');
}

function getCurrentUserRole() {
  if (isCurrentUserAdmin()) return 'admin';
  const role = normalizeText(state.authUser && state.authUser.role ? state.authUser.role : '');
  if (role === 'courier') return 'courier';
  return 'customer';
}

function isCurrentUserCourier() {
  return getCurrentUserRole() === 'courier';
}

function getOrderKey(order) {
  if (!order) return '';
  return String(order.dbId || order.id || '').trim();
}

function readClosedOrdersSet() {
  if (!(state.closedOrders instanceof Set)) state.closedOrders = new Set();
  return state.closedOrders;
}

function writeClosedOrdersSet(setRef) {
  state.closedOrders = setRef instanceof Set ? setRef : new Set();
}

function isCurrentUserAdmin() {
  const email = getAuthEmail();
  return !!email && ADMIN_EMAILS.some((adminEmail) => normalizeText(adminEmail) === email);
}

function loadCouriersLocal() {
  state.couriers = [];
}

function saveCouriersLocal() {
  // Fluxo global: não persistir em localStorage.
}

function getCourierById(courierId) {
  const id = String(courierId || '').trim();
  if (!id) return null;
  return (state.couriers || []).find((courier) => String(courier.id || '').trim() === id) || null;
}

function resolveCourierByEmail(email) {
  const target = normalizeText(email);
  if (!target) return null;
  return (state.couriers || []).find((courier) => normalizeText(courier.email || '') === target) || null;
}

function resolveRoleForEmail(email) {
  const normalizedEmail = normalizeText(email);
  if (!normalizedEmail) return 'customer';
  if (ADMIN_EMAILS.some((adminEmail) => normalizeText(adminEmail) === normalizedEmail)) return 'admin';
  const courier = resolveCourierByEmail(normalizedEmail);
  if (courier) return 'courier';
  return 'customer';
}

function getCategoryIcon(category = '') {
  const key = normalizeText(category);
  if (key.includes('hamburg') || key.includes('hambúrg') || key.includes('x-') || key.includes('smash')) return ICONS.burger;
  if (key.includes('por') || key.includes('porção') || key.includes('porcoes') || key.includes('porções')) return ICONS.fries;
  if (key.includes('combo')) return ICONS.combo;
  if (key.includes('cerveja')) return ICONS.beers;
  if (key.includes('vinho')) return ICONS.wines;
  if (key.includes('destil')) return ICONS.spirits;
  if (key.includes('espumante')) return ICONS.sparkling;
  if (key.includes('energet')) return ICONS.energy;
  if (key.includes('nao alcool') || key.includes('nao-alcool') || key.includes('sem alcool') || key.includes('refrigerante') || key.includes('soda')) return ICONS.soft;
  return ICONS.burger;
}

function safeIcon(icon, fallback) {
  const value = String(icon || '').trim();
  if (!value || value === '?' || value === '??') return fallback;
  return value;
}

function parsePrice(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0;

  const value = String(raw ?? '').trim();
  if (!value) return 0;

  const normalized = value.replace(/\s/g, '').replace(/^R\$\s*/i, '');
  const hasComma = normalized.includes(',');
  const hasDot = normalized.includes('.');

  if (hasComma && hasDot) {
    if (normalized.lastIndexOf(',') > normalized.lastIndexOf('.')) {
      const br = normalized.replace(/\./g, '').replace(',', '.');
      const parsedBr = parseFloat(br);
      return Number.isFinite(parsedBr) ? parsedBr : 0;
    }
    const us = normalized.replace(/,/g, '');
    const parsedUs = parseFloat(us);
    return Number.isFinite(parsedUs) ? parsedUs : 0;
  }

  if (hasComma) {
    const br = normalized.replace(',', '.');
    const parsedBr = parseFloat(br);
    return Number.isFinite(parsedBr) ? parsedBr : 0;
  }

  const parsed = parseFloat(normalized);
  return Number.isFinite(parsed) ? parsed : 0;
}

function getRowValue(row, keys = []) {
  const entries = Object.entries(row || {});
  for (const key of keys) {
    const normalizedTarget = normalizeText(key);
    const match = entries.find(([entryKey]) => normalizeText(entryKey) === normalizedTarget);
    if (match) return match[1];
  }
  return '';
}

function getRowField(row, aliases = []) {
  const entries = Object.entries(row || {});
  for (const alias of aliases) {
    const target = normalizeText(alias);
    const match = entries.find(([k]) => normalizeText(k) === target);
    if (match) return match[1];
  }
  return '';
}

function parseExtrasValue(raw) {
  if (Array.isArray(raw)) return raw;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(String(raw));
    return Array.isArray(parsed) ? parsed : [];
  } catch (_err) {
    return [];
  }
}

async function fetchRemoteProductsRows() {
  const client = initRemoteClient();
  if (!client) return null;
  const tryTables = ['produtos', 'products'];
  for (const table of tryTables) {
    try {
      const { data, error } = await client
        .from(table)
        .select('*')
        .order('created_at', { ascending: false });
      if (error) throw error;
      return Array.isArray(data) ? data : [];
    } catch (_err) {}
  }
  return null;
}

function mapDbProductToApp(row, idx = 0) {
  const categoria = String(getRowField(row, ['categoria', 'Categoria']) || 'Sem categoria').trim();
  const nome = String(getRowField(row, ['nome', 'produto', 'Nome', 'Produto']) || '').trim();
  const preco = parsePrice(getRowField(row, ['preco', 'valor', 'Preco', 'Valor']));
  const emoji = safeIcon(getRowField(row, ['emoji', 'icone', 'ícone']), getCategoryIcon(categoria));
  return {
    id: String(getRowField(row, ['id', 'ID']) || `${idx + 1}`),
    nome,
    categoria,
    preco,
    precoPromo: parsePrice(getRowField(row, ['preco_promo', 'precoPromo', 'promocao_preco'])) || null,
    descricao: String(getRowField(row, ['descricao', 'descrição', 'Descrição']) || ''),
    image: resolveProductImageByName(
      nome,
      String(getRowField(row, ['image', 'imagem', 'url_da_imagem', 'URL da imagem']) || '')
    ),
    emoji,
    estoque: parseInt(getRowField(row, ['estoque', 'Estoque']) || 99, 10),
    ativo: String(getRowField(row, ['ativo', 'disponivel', 'Ativo']) || 'sim').toLowerCase() !== 'nao',
    destaque: String(getRowField(row, ['destaque']) || 'nao').toLowerCase() === 'sim' || !!getRowField(row, ['destaque']),
    promocao: String(getRowField(row, ['promocao']) || 'nao').toLowerCase() === 'sim' || !!getRowField(row, ['promocao']),
    extras: parseExtrasValue(getRowField(row, ['extras', 'adicionais'])),
    subcategoria: String(getRowField(row, ['subcategoria']) || ''),
    order: String(getRowField(row, ['order']) || '')
  };
}

function mapAppProductToDb(product) {
  return {
    id: product.id || undefined,
    nome: product.nome || '',
    categoria: product.categoria || '',
    subcategoria: product.subcategoria || null,
    descricao: product.descricao || null,
    image: product.image || null,
    preco: Number(product.preco || 0),
    preco_promo: product.precoPromo ? Number(product.precoPromo) : null,
    estoque: Number(product.estoque ?? 0),
    ativo: product.ativo !== false,
    destaque: !!product.destaque,
    promocao: !!product.promocao,
    extras: Array.isArray(product.extras) ? product.extras : [],
    "order": product.order || null
  };
}

async function upsertProductRemote(product) {
  const client = initRemoteClient();
  if (!client) throw new Error('Supabase nao configurado.');
  const payload = mapAppProductToDb(product);
  const tryTables = ['produtos', 'products'];
  let lastError = null;
  for (const table of tryTables) {
    try {
      const { data, error } = await client
        .from(table)
        .upsert(payload, { onConflict: 'id' })
        .select('*')
        .single();
      if (error) throw error;
      return data;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('Falha ao salvar produto no banco.');
}

async function deleteProductRemote(productId) {
  const client = initRemoteClient();
  if (!client) throw new Error('Supabase nao configurado.');
  const tryTables = ['produtos', 'products'];
  let lastError = null;
  for (const table of tryTables) {
    try {
      const { error } = await client.from(table).delete().eq('id', productId);
      if (error) throw error;
      return true;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('Falha ao excluir produto no banco.');
}

function mapRemoteOrderRow(row) {
  const dbId = String(getRowField(row, ['id', 'ID']) || '').trim();
  const code = String(getRowField(row, ['order_code', 'codigo', 'id_pedido']) || '').trim();
  const itemsRaw = getRowField(row, ['items', 'itens']);
  let itens = '';
  if (Array.isArray(itemsRaw)) {
    itens = itemsRaw.map((item) => `${item.quantity || item.qty || 1}x ${item.name || item.nome || 'Item'}`).join(', ');
  } else {
    itens = String(itemsRaw || '');
  }
  const totalNum = Number(getRowField(row, ['total']) || 0);
  const paymentMethod = String(getRowField(row, ['payment_method', 'pagamento']) || '').trim();
  const changeFor = getRowField(row, ['change_for']);
  const payment = paymentMethod === 'cash'
    ? (changeFor ? `dinheiro (troco:${changeFor})` : 'dinheiro')
    : (paymentMethod === 'card_delivery' ? 'cartao' : (paymentMethod || 'nao informado'));

  return {
    id: code || `#${dbId.slice(-5)}`,
    dbId,
    email: String(getRowField(row, ['email']) || ''),
    nome: String(getRowField(row, ['usuario', 'nome']) || ''),
    telefone: String(getRowField(row, ['telefone']) || ''),
    endereco: sanitizeAddressText(getRowField(row, ['endereco']) || ''),
    pagamento: payment,
    observacoes: String(getRowField(row, ['observacoes']) || ''),
    itens: itens || 'Itens do pedido',
    subtotal: String(getRowField(row, ['subtotal']) || ''),
    total: totalNum ? totalNum.toFixed(2) : String(getRowField(row, ['total']) || '0.00'),
    status: normalizeOrderStatus(getRowField(row, ['status']) || 'pending'),
    data: new Date(getRowField(row, ['created_at', 'data']) || Date.now()).toLocaleString('pt-BR'),
    acceptedAt: toIsoString(getRowField(row, ['accepted_at'])),
    preparingAt: toIsoString(getRowField(row, ['preparing_at'])),
    inRouteAt: toIsoString(getRowField(row, ['in_route_at'])),
    deliveredAt: toIsoString(getRowField(row, ['delivered_at'])),
    courierId: String(getRowField(row, ['courier_id']) || '').trim() || null,
    courierName: String(getRowField(row, ['courier_name']) || '').trim() || null,
    courierEmail: String(getRowField(row, ['courier_email']) || '').trim() || null,
    assignedAt: toIsoString(getRowField(row, ['assigned_at'])),
    assignedBy: String(getRowField(row, ['assigned_by']) || '').trim() || null,
    deliveredBy: String(getRowField(row, ['delivered_by']) || '').trim() || null,
    deliveryTracking: {
      active: false,
      startedBy: null,
      lat: null,
      lng: null,
      accuracy: null,
      heading: null,
      speed: null,
      updatedAt: null
    }
  };
}

function normalizeStoredOrder(order = {}) {
  return {
    ...order,
    status: normalizeOrderStatus(order.status),
    courierId: order.courierId || null,
    courierName: order.courierName || null,
    courierEmail: order.courierEmail || null,
    assignedAt: toIsoString(order.assignedAt) || null,
    assignedBy: order.assignedBy || null,
    deliveredBy: order.deliveredBy || null,
    deliveryTracking: getTrackingFromOrder(order)
  };
}

async function syncCouriersFromRemote() {
  if (shouldBackoffRemoteRequests()) return false;
  const client = initRemoteClient();
  if (!client) return false;
  try {
    const { data, error } = await client
      .from('couriers')
      .select('id,user_id,name,email,phone,vehicle,area,active')
      .order('created_at', { ascending: false });
    if (error) throw error;
    state.couriers = (Array.isArray(data) ? data : []).map((row) => ({
      id: String(row.id || '').trim(),
      userId: row.user_id || null,
      name: String(row.name || '').trim(),
      email: String(row.email || '').trim(),
      phone: String(row.phone || '').trim(),
      vehicle: String(row.vehicle || '').trim(),
      area: String(row.area || '').trim(),
      active: row.active !== false
    })).filter((row) => row.id && row.name);
    saveCouriersLocal();
    clearRemoteBackoff();
    return true;
  } catch (err) {
    registerRemoteFailure('entregadores', err);
    return false;
  }
}

async function saveCourierRemote(courier) {
  const client = initRemoteClient();
  if (!client) return null;
  const payload = {
    id: courier.id || undefined,
    name: courier.name || '',
    email: courier.email || '',
    phone: courier.phone || null,
    vehicle: courier.vehicle || null,
    area: courier.area || null,
    active: courier.active !== false
  };
  const { data, error } = await client
    .from('couriers')
    .upsert(payload, { onConflict: 'id' })
    .select('id')
    .single();
  if (error) throw error;
  return data || null;
}

async function deleteCourierRemote(courierId) {
  const client = initRemoteClient();
  if (!client) return;
  const { error } = await client.from('couriers').delete().eq('id', courierId);
  if (error) throw error;
}

async function syncOrdersFromRemote() {
  if (shouldBackoffRemoteRequests()) return false;
  const client = initRemoteClient();
  if (!client) return false;
  try {
    const { data: orderRows, error: ordersError } = await client
      .from('orders')
      .select('*')
      .order('created_at', { ascending: false });
    if (ordersError) throw ordersError;

    const orderIds = (Array.isArray(orderRows) ? orderRows : []).map((row) => row.id).filter(Boolean);
    let trackingRows = [];
    if (orderIds.length) {
      const { data: trk, error: trackingError } = await client
        .from('order_tracking')
        .select('*')
        .in('order_id', orderIds);
      if (!trackingError && Array.isArray(trk)) trackingRows = trk;
    }
    const trackingByOrder = new Map(
      (trackingRows || []).map((row) => [String(row.order_id || ''), normalizeTrackingRow(row)])
    );

    state.orders = (Array.isArray(orderRows) ? orderRows : []).map((row) => {
      const mapped = mapRemoteOrderRow(row);
      const tracking = trackingByOrder.get(String(row.id || ''));
      return normalizeStoredOrder({
        ...mapped,
        deliveryTracking: tracking || mapped.deliveryTracking
      });
    });
    clearRemoteBackoff();
    return true;
  } catch (err) {
    registerRemoteFailure('pedidos', err);
    return false;
  }
}

async function persistOrderRemote({ name, phone, address, notes, payment, change, subtotal, total, orderCode }) {
  const client = initRemoteClient();
  if (!client) throw new Error('Supabase nao configurado.');
  const payload = {
    order_code: orderCode,
    email: state.authUser?.email || null,
    usuario: name,
    telefone: phone,
    endereco: sanitizeAddressText(address),
    observacoes: notes || null,
    payment_method: payment || null,
    change_for: change || null,
    subtotal: Number(subtotal || 0),
    total: Number(total || 0),
    status: 'pending',
    items: state.cart.map((i) => ({
      id: i.id,
      name: i.nome,
      qty: i.qty,
      price: i.preco,
      options: i.options || null
    }))
  };
  const { data, error } = await client.from('orders').insert(payload).select('id,order_code').single();
  if (error) throw error;
  return data || null;
}

async function refreshOrdersFromStorage() {
  await syncOrdersFromRemote();
}

function startOrdersSyncLoop() {
  if (ordersSyncTimer) clearInterval(ordersSyncTimer);
  ordersSyncTimer = setInterval(() => {
    Promise.all([refreshOrdersFromStorage(), syncCouriersFromRemote()]).finally(() => {
      const ordersPageActive = document.getElementById('pageOrders')?.classList.contains('active');
      const courierPageActive = document.getElementById('pageCourier')?.classList.contains('active');
      const profilePageActive = document.getElementById('pageProfile')?.classList.contains('active');
      const detailsPageActive = document.getElementById('pageOrderDetails')?.classList.contains('active');
      const adminTrackingPageActive = document.getElementById('pageAdminTracking')?.classList.contains('active');
      if (ordersPageActive) renderOrdersList();
      if (courierPageActive) renderCourierOrdersPage();
      if (profilePageActive) renderProfileOrders();
      if (detailsPageActive && state.selectedOrderKey) renderOrderDetailsPage(state.selectedOrderKey);
      if (adminTrackingPageActive && state.adminTrackingOrderKey) renderAdminTrackingPage(state.adminTrackingOrderKey);
    });
  }, 10000);
}

function formatDateBR(dateValue) {
  if (!dateValue) return '';
  const d = new Date(dateValue);
  if (Number.isNaN(d.getTime())) return '';
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

window.addEventListener('DOMContentLoaded', () => {
  setLocationLabel();
  loadCouriersLocal();
  initLocalAuth();
  bindGlobalEvents();
  setTimeout(() => {
    const splash = document.getElementById('splash');
    splash.style.transition = 'opacity 0.5s';
    splash.style.opacity = '0';
    setTimeout(() => {
      splash.style.display = 'none';
      document.getElementById('app').style.display = 'flex';
      loadData();
      syncCouriersFromRemote().then(() => {
        if (document.getElementById('pageCourier')?.classList.contains('active')) renderCourierOrdersPage();
      });
      refreshOrdersFromStorage();
      startOrdersSyncLoop();
      updateCartCount();
      setupPaymentToggle();
      renderAccountMenu();
      updateAccountButton();
    }, 500);
  }, 2000);
});

function bindGlobalEvents() {
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      closeAccountMenu();
      closeLocationModal();
      closeAuthModal();
      closeProductEditModal();
      closeDrawer();
    }
  });
  window.addEventListener('beforeunload', () => {
    if (state.adminTrackingWatchId != null) {
      navigator.geolocation.clearWatch(state.adminTrackingWatchId);
      state.adminTrackingWatchId = null;
    }
    Object.keys(state.orderTrackingSubscriptions).forEach((orderKey) => unsubscribeOrderRealtime(orderKey));
  });
}

function escapeHtml(str = '') { return str.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;'); }
function setLocationLabel() { const el = document.getElementById('locationText'); if (el) el.textContent = state.location || 'Onde entregar?'; }

function openLocationModal() {
  state.locationDraft = state.location || '';
  const overlay = document.getElementById('locationOverlay');
  const input = document.getElementById('locationInput');
  if (!overlay || !input) return;
  input.value = state.locationDraft;
  overlay.style.display = 'flex';
  setTimeout(() => input.focus(), 30);
}
function closeLocationModal() { const el = document.getElementById('locationOverlay'); if (el) el.style.display = 'none'; }
function onLocationInput(value) { state.locationDraft = value; }
function clearLocation() {
  state.location = ''; state.locationDraft = '';
  setLocationLabel();
  const input = document.getElementById('locationInput');
  if (input) { input.value = ''; input.focus(); }
  showToast('Endereco removido.', 'success');
}
function submitLocation(event) {
  event.preventDefault();
  const value = (state.locationDraft || '').trim();
  if (value.length < 6) { showToast('Digite um endereco mais completo.', 'error'); return; }
  state.location = value;
  setLocationLabel();
  closeLocationModal();
  showToast('Endereco de entrega salvo!', 'success');
}

function toggleAccountMenu() {
  const menu = document.getElementById('accountMenu');
  if (!menu) return;

  // Sem sessão, abre login direto (evita inconsistências de menu no mobile/Safari).
  if (!state.authUser) {
    openAuthModal('login');
    return;
  }

  menu.classList.contains('open') ? closeAccountMenu() : openAccountMenu();
}
function openAccountMenu() {
  renderAccountMenu();
  const menu = document.getElementById('accountMenu');
  const backdrop = document.getElementById('accountMenuBackdrop');
  if (!menu || !backdrop) return;
  menu.classList.add('open'); backdrop.classList.add('open');
}
function closeAccountMenu() {
  const menu = document.getElementById('accountMenu');
  const backdrop = document.getElementById('accountMenuBackdrop');
  if (!menu || !backdrop) return;
  menu.classList.remove('open'); backdrop.classList.remove('open');
}

function updateAccountButton() {
  const avatar = document.getElementById('accountAvatar');
  const btn = document.getElementById('accountBtn');
  const adminBtn = document.querySelector('.admin-header-btn');
  if (adminBtn) adminBtn.style.display = isCurrentUserAdmin() ? 'inline-flex' : 'none';
  if (!avatar || !btn) return;
  if (!state.authUser) {
    avatar.textContent = ICONS.user;
    btn.classList.remove('logged-in');
    btn.onclick = () => openAuthModal('login');
    return;
  }
  const name = state.authUser.displayName || state.authUser.email || 'U';
  avatar.textContent = name.trim().charAt(0).toUpperCase();
  btn.classList.add('logged-in');
  btn.onclick = () => toggleAccountMenu();
}

function renderAccountMenu() {
  const menu = document.getElementById('accountMenu');
  if (!menu) return;
  if (!state.authUser) {
    menu.innerHTML = `
      <button class="account-menu-btn account-menu-login-btn" onclick="openAuthModal('login')">Entrar</button>
      <button class="account-menu-btn" onclick="openAuthModal('register')">Criar conta</button>
      <div class="account-divider"></div>
      <button class="account-menu-btn" onclick="openOrders();closeAccountMenu()">Meus pedidos</button>
    `;
    return;
  }
  const userName = escapeHtml(state.authUser.displayName || 'Cliente');
  const userEmail = escapeHtml(state.authUser.email || '');
  const role = getCurrentUserRole();
  const roleLabel = role === 'admin' ? 'Administrador' : (role === 'courier' ? 'Entregador' : 'Cliente');
  const courierEntry = (role === 'courier' || role === 'admin')
    ? `<button class="account-menu-btn" onclick="openCourierPanel();closeAccountMenu()">Minhas entregas</button>`
    : '';
  menu.innerHTML = `
    <div class="account-user-name">${userName}</div>
    <div class="account-user-email">${userEmail}</div>
    <div class="account-user-role">${roleLabel}</div>
    <button class="account-menu-btn" onclick="openProfile()">Meu perfil</button>
    <button class="account-menu-btn" onclick="openOrders();closeAccountMenu()">Meus pedidos</button>
    ${courierEntry}
    <div class="account-divider"></div>
    <button class="account-menu-btn danger" onclick="logoutUser()">Sair</button>
  `;
}

function getProfileData(email) {
  const metadata = (state.authUser && state.authUser.userMetadata) || {};
  return {
    name: String(metadata.display_name || metadata.name || state.authUser?.displayName || '').trim(),
    email: email || '',
    phone: String(metadata.phone || '').trim(),
    birthDate: String(metadata.birth_date || '').trim()
  };
}

function renderProfilePanel() {
  if (!state.authUser || !state.authUser.email) return;
  const profile = getProfileData(state.authUser.email);
  const nameInput = document.getElementById('profileName');
  const emailInput = document.getElementById('profileEmail');
  const phoneInput = document.getElementById('profilePhone');
  const birthInput = document.getElementById('profileBirthDate');
  if (nameInput) nameInput.value = profile.name;
  if (emailInput) emailInput.value = profile.email;
  if (phoneInput) phoneInput.value = profile.phone;
  if (birthInput) birthInput.value = profile.birthDate;
}

async function saveProfilePanel() {
  if (!state.authUser || !state.authUser.email) {
    openAuthModal('login');
    return;
  }

  const name = (document.getElementById('profileName')?.value || '').trim();
  const phone = (document.getElementById('profilePhone')?.value || '').trim();
  const birthDate = (document.getElementById('profileBirthDate')?.value || '').trim();
  if (name.length < 2) {
    showToast('Informe um nome valido.', 'error');
    return;
  }

  const email = state.authUser.email;
  const client = initRemoteClient();
  if (!client) {
    showToast('Supabase nao configurado.', 'error');
    return;
  }
  const { error } = await client.auth.updateUser({
    data: {
      display_name: name,
      phone: phone || null,
      birth_date: birthDate || null
    }
  });
  if (error) {
    showToast('Falha ao atualizar perfil no Supabase.', 'error');
    return;
  }

  state.authUser.displayName = name;
  state.authUser.userMetadata = {
    ...(state.authUser.userMetadata || {}),
    display_name: name,
    phone: phone || '',
    birth_date: birthDate || ''
  };

  updateAccountButton();
  renderAccountMenu();
  showToast('Perfil atualizado com sucesso!', 'success');
}

function openProfile() {
  closeAccountMenu();
  if (!state.authUser) {
    openAuthModal('login');
    return;
  }
  showPage('pageProfile');
  renderProfilePanel();
}
function openAuthModal(mode = 'login') { closeAccountMenu(); switchAuthMode(mode); const overlay = document.getElementById('authOverlay'); if (overlay) overlay.style.display = 'flex'; }
function closeAuthModal() { const overlay = document.getElementById('authOverlay'); if (overlay) overlay.style.display = 'none'; clearAuthFeedback(); }
function switchAuthMode(mode) {
  state.authMode = mode === 'register' ? 'register' : 'login';
  const loginForm = document.getElementById('loginForm');
  const registerForm = document.getElementById('registerForm');
  const tabLogin = document.getElementById('tabLogin');
  const tabRegister = document.getElementById('tabRegister');
  const title = document.getElementById('authTitle');
  if (!loginForm || !registerForm || !tabLogin || !tabRegister || !title) return;
  const isLogin = state.authMode === 'login';
  loginForm.style.display = isLogin ? 'flex' : 'none';
  registerForm.style.display = isLogin ? 'none' : 'flex';
  tabLogin.classList.toggle('active', isLogin);
  tabRegister.classList.toggle('active', !isLogin);
  title.textContent = isLogin ? 'Entrar na conta' : 'Criar conta';
  clearAuthFeedback();
}
function clearAuthFeedback() { const box = document.getElementById('authFeedback'); if (!box) return; box.style.display = 'none'; box.textContent = ''; box.className = 'auth-feedback'; }
function showAuthFeedback(message, type = 'error') { const box = document.getElementById('authFeedback'); if (!box) return; box.textContent = message; box.className = `auth-feedback ${type}`; box.style.display = 'block'; }
function setAuthLoading(loading) {
  state.authLoading = loading;
  const loginBtn = document.getElementById('loginSubmitBtn');
  const registerBtn = document.getElementById('registerSubmitBtn');
  const loginForm = document.getElementById('loginForm');
  const registerForm = document.getElementById('registerForm');
  if (loginBtn) loginBtn.textContent = loading ? 'Entrando...' : 'Entrar';
  if (registerBtn) registerBtn.textContent = loading ? 'Criando conta...' : 'Criar conta';
  if (loginForm) loginForm.classList.toggle('auth-loading', loading);
  if (registerForm) registerForm.classList.toggle('auth-loading', loading);
}
function formatAuthError(_err) {
  return 'Nao foi possivel concluir a operacao. Tente novamente.';
}

function applyAuthUserFromSupabase(rawUser) {
  if (!rawUser || !rawUser.email) {
    state.authUser = null;
    updateAccountButton();
    renderAccountMenu();
    return;
  }
  const email = String(rawUser.email || '').trim();
  const metadata = rawUser.user_metadata || {};
  const courier = resolveCourierByEmail(email);
  const role = resolveRoleForEmail(email);
  state.authUser = {
    id: rawUser.id || null,
    email,
    displayName: String(metadata.display_name || metadata.name || email.split('@')[0]).trim(),
    role,
    courierId: courier ? courier.id : null,
    userMetadata: metadata
  };
  updateAccountButton();
  renderAccountMenu();
}

async function initSupabaseAuth() {
  const client = initRemoteClient();
  if (!client) {
    state.authUser = null;
    updateAccountButton();
    renderAccountMenu();
    return;
  }
  try {
    const { data, error } = await client.auth.getSession();
    if (error) throw error;
    applyAuthUserFromSupabase(data && data.session ? data.session.user : null);
  } catch (_err) {
    applyAuthUserFromSupabase(null);
  }
  if (authStateSubscription && authStateSubscription.subscription) {
    authStateSubscription.subscription.unsubscribe();
  }
  authStateSubscription = client.auth.onAuthStateChange((_event, session) => {
    applyAuthUserFromSupabase(session ? session.user : null);
  });
}

function mapSupabaseAuthError(err) {
  const msg = String(err && err.message ? err.message : '').toLowerCase();
  if (msg.includes('invalid login credentials')) return 'Credenciais invalidas no Supabase.';
  if (msg.includes('email not confirmed')) return 'Confirme seu e-mail antes de entrar.';
  if (msg.includes('already registered') || msg.includes('already been registered')) return 'Este e-mail ja esta em uso.';
  if (msg.includes('password should be at least')) return 'A senha deve ter no minimo 6 caracteres.';
  return formatAuthError(err);
}

function initLocalAuth() {
  initSupabaseAuth().catch(() => {
    applyAuthUserFromSupabase(null);
  });
}

async function submitLogin(event) {
  event.preventDefault();
  if (state.authLoading) return;
  const email = document.getElementById('loginEmail').value.trim();
  const password = document.getElementById('loginPassword').value;
  if (!email || !password) { showAuthFeedback('Preencha e-mail e senha.'); return; }
  clearAuthFeedback();
  setAuthLoading(true);
  try {
    const client = initRemoteClient();
    if (!client) {
      showAuthFeedback('Supabase nao configurado.');
      return;
    }
    const { data, error } = await client.auth.signInWithPassword({ email, password });
    if (error) throw error;
    applyAuthUserFromSupabase(data && data.user ? data.user : null);
    showToast('Login realizado com sucesso!', 'success');
    closeAuthModal();
  } catch (err) {
    showAuthFeedback(mapSupabaseAuthError(err));
  } finally {
    setAuthLoading(false);
  }
}

async function submitRegister(event) {
  event.preventDefault();
  if (state.authLoading) return;
  const name = document.getElementById('registerName').value.trim();
  const birthDate = document.getElementById('registerBirthDate').value;
  const email = document.getElementById('registerEmail').value.trim();
  const password = document.getElementById('registerPassword').value;
  const confirmPassword = document.getElementById('registerConfirmPassword').value;
  if (name.length < 2) { showAuthFeedback('Informe seu nome completo.'); return; }
  if (!birthDate) { showAuthFeedback('Informe sua data de nascimento.'); return; }
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(email)) { showAuthFeedback('Informe um e-mail valido.'); return; }
  if (password.length < 6) { showAuthFeedback('A senha deve ter no minimo 6 caracteres.'); return; }
  if (password !== confirmPassword) { showAuthFeedback('As senhas nao conferem.'); return; }
  clearAuthFeedback();
  setAuthLoading(true);
  try {
    const client = initRemoteClient();
    if (!client) {
      showAuthFeedback('Supabase nao configurado.');
      return;
    }
    const { data, error } = await client.auth.signUp({
      email,
      password,
      options: {
        data: {
          display_name: name,
          birth_date: birthDate
        }
      }
    });
    if (error) throw error;
    applyAuthUserFromSupabase(data && data.user ? data.user : null);
    showToast('Conta criada com sucesso!', 'success');
    closeAuthModal();
  } catch (err) {
    showAuthFeedback(mapSupabaseAuthError(err));
  } finally { setAuthLoading(false); }
}

async function logoutUser() {
  const client = initRemoteClient();
  if (client) {
    try { await client.auth.signOut(); } catch (_err) {}
  }
  state.authUser = null;
  updateAccountButton();
  renderAccountMenu();
  closeAccountMenu();
  showToast('Voce saiu da conta.', 'success');
}

async function loadData() {
  showLoading(true);
  const remoteProducts = await fetchRemoteProductsRows();
  if (Array.isArray(remoteProducts)) {
    state.products = remoteProducts.map((p, idx) => mapDbProductToApp(p, idx)).filter(p => p.nome && Number.isFinite(p.preco));
  } else {
    state.products = getDemoProducts();
    showToast('Sem conexão com banco de produtos. Exibindo cardápio local.', 'error');
  }

  const categoryMap = new Map();
  state.products.forEach((product) => {
    if (!categoryMap.has(product.categoria)) {
      categoryMap.set(product.categoria, {
        id: String(categoryMap.size + 1),
        nome: product.categoria,
        emoji: safeIcon(product.emoji, getCategoryIcon(product.categoria))
      });
    }
  });
  state.categories = Array.from(categoryMap.values());

  await refreshOrdersFromStorage();
  renderCategories();
  renderProducts();
  showLoading(false);
}

function getDemoProducts() {
  return [
    {id:'1',nome:'X-Bacon Parada',categoria:'Hambúrgueres',preco:27.90,descricao:'Pão artesanal, hambúrguer suculento, queijo e bacon crocante.',emoji:ICONS.burger,estoque:40,ativo:true, destaque:true, extras:[{id:'q',label:'Queijo',price:3},{id:'b',label:'Bacon',price:4},{id:'x',label:'Hamburguer extra',price:7},{id:'s',label:'Sem cebola',price:0}]},
    {id:'2',nome:'Smash da Casa',categoria:'Hambúrgueres',preco:24.90,descricao:'Smash burger duplo, molho especial e queijo derretido.',emoji:ICONS.burger,estoque:35,ativo:true, extras:[{id:'q',label:'Queijo',price:3},{id:'b',label:'Bacon',price:4},{id:'p',label:'Ponto da carne',price:0}]},
    {id:'3',nome:'X-Tudo Supreme',categoria:'Hambúrgueres',preco:34.90,descricao:'O clássico completo: queijo, bacon, ovo, cebola e picles.',emoji:ICONS.burger,estoque:25,ativo:true, extras:[{id:'q',label:'Queijo',price:3},{id:'b',label:'Bacon',price:4},{id:'e',label:'Molho extra',price:2}]},
    {id:'4',nome:'Combo Obrigatório',categoria:'Combos',preco:44.90,descricao:'Hambúrguer + batata + refrigerante 350ml.',emoji:ICONS.combo,estoque:60,ativo:true},
    {id:'5',nome:'Batata Suprema',categoria:'Porções',preco:18.90,descricao:'Porção grande de batata rústica, crocante e temperada.',emoji:ICONS.fries,estoque:50,ativo:true},
    {id:'6',nome:'Onion Rings',categoria:'Porções',preco:16.90,descricao:'Anéis de cebola empanados e crocantes.',emoji:'\u{1F35F}',estoque:40,ativo:true},
    {id:'7',nome:'Coca-Cola Lata 350ml',categoria:'Refrigerantes',preco:6.90,descricao:'Refrigerante gelado.',emoji:ICONS.soda,estoque:120,ativo:true},
    {id:'8',nome:'Heineken Long Neck 330ml',categoria:'Cervejas',preco:11.90,descricao:'Cerveja gelada e refrescante.',image:'imagem/bebida/heinekenLongNeck.png',emoji:ICONS.beers,estoque:80,ativo:true},
    {id:'9',nome:'Brahma 600ml',categoria:'Cervejas',preco:9.90,descricao:'Cerveja para acompanhar seu lanche.',emoji:ICONS.beers,estoque:90,ativo:true},
    {id:'10',nome:'Suco Natural 300ml',categoria:'Sucos / Drinks',preco:8.90,descricao:'Suco natural gelado, opção leve.',emoji:ICONS.juice,estoque:30,ativo:true},
    {id:'11',nome:'Adicional Queijo',categoria:'Adicionais / Extras',preco:3.00,descricao:'Fatias extras de queijo.',emoji:ICONS.burger,estoque:999,ativo:true}
  ];
}
function getDemoCategories() {
  return [
    {id:'1',nome:'Hambúrgueres',emoji:ICONS.burger},
    {id:'2',nome:'Combos',emoji:ICONS.combo},
    {id:'3',nome:'Porções',emoji:ICONS.fries},
    {id:'4',nome:'Bebidas',emoji:ICONS.soda},
    {id:'5',nome:'Refrigerantes',emoji:ICONS.soda},
    {id:'6',nome:'Cervejas',emoji:ICONS.beers},
    {id:'7',nome:'Sucos / Drinks',emoji:ICONS.juice},
    {id:'8',nome:'Adicionais / Extras',emoji:ICONS.burger}
  ];
}

function renderCategories() {
  const scroll = document.getElementById('categoriesScroll');
  if (!scroll) return;
  scroll.innerHTML = '';
  const allBtn = document.createElement('button');
  allBtn.type = 'button';
  allBtn.className = `cat-pill ${state.currentFilter === 'todos' ? 'active' : ''}`;
  const allEmoji = document.createElement('span');
  allEmoji.className = 'cat-emoji';
  allEmoji.textContent = '\u{1F31F}';
  allBtn.appendChild(allEmoji);
  allBtn.appendChild(document.createTextNode('Todos'));
  allBtn.onclick = () => filterCat('todos');
  scroll.appendChild(allBtn);

  state.categories.forEach(cat => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `cat-pill ${state.currentFilter === cat.nome ? 'active' : ''}`;
    const emojiSpan = document.createElement('span');
    emojiSpan.className = 'cat-emoji';
    emojiSpan.textContent = safeIcon(cat.emoji, getCategoryIcon(cat.nome));
    btn.appendChild(emojiSpan);
    btn.appendChild(document.createTextNode(cat.nome));
    btn.onclick = () => filterCat(cat.nome);
    scroll.appendChild(btn);
  });
}
function renderProducts() {
  const grid = document.getElementById('productsGrid');
  const empty = document.getElementById('emptyState');
  let filtered = state.products;
  if (state.currentFilter !== 'todos') {
    const currentFilter = normalizeText(state.currentFilter);
    filtered = filtered.filter(p => normalizeText(p.categoria) === currentFilter);
  }
  if (state.currentSearch) {
    const q = state.currentSearch.toLowerCase();
    filtered = filtered.filter(p => p.nome.toLowerCase().includes(q) || p.categoria.toLowerCase().includes(q));
  }
  document.getElementById('productsTitle').textContent = 'Todos os produtos';
  if (filtered.length === 0) { grid.innerHTML=''; grid.style.display='none'; empty.style.display='block'; return; }
  empty.style.display='none'; grid.style.display='grid';
  grid.innerHTML = filtered.map(p => {
    const resolvedImage = resolveProductImageByName(p.nome, p.image);
    const imgStyle = resolvedImage
      ? `style="background-image:url('${escapeHtml(resolvedImage)}');background-size:70% auto;background-position:center 58%;background-repeat:no-repeat"`
      : '';
    const badge = p.destaque ? `<div class="product-badge">Mais vendido</div>` : (p.promocao ? `<div class="product-badge">Promo</div>` : '');
    const descricao = escapeHtml(p.descricao || 'Feito na hora com ingredientes selecionados.');
    return `
    <div class="product-card" onclick="openProduct('${p.id}')">
      ${badge}
      <div class="product-img" ${imgStyle}>${!resolvedImage?safeIcon(p.emoji, getCategoryIcon(p.categoria)):''}</div>
      <div class="product-info">
        <div class="product-name">${escapeHtml(p.nome)}</div>
        <div class="product-cat">${escapeHtml(p.categoria || '')}</div>
        <div class="product-desc">${descricao}</div>
        <div class="product-footer">
          <div class="product-price">R$ ${Number(p.preco||0).toFixed(2).replace('.',',')}</div>
          ${p.estoque > 0 ? `<button class="add-btn" onclick="event.stopPropagation();quickAdd('${p.id}')">Adicionar</button>` : `<span class="out-of-stock">Esgotado</span>`}
        </div>
      </div>
    </div>`;
  }).join('');
}
function showLoading(show) { if (show) { const g = document.getElementById('productsGrid'); g.innerHTML='<div class="loading-state"><div class="spinner"></div><p>Carregando...</p></div>'; g.style.display='grid'; } }
function filterCat(cat) { state.currentFilter = cat; renderCategories(); renderProducts(); }
function filterProducts(val) { state.currentSearch = val.trim(); document.getElementById('searchClear').style.display = val?'block':'none'; renderProducts(); }
function clearSearch() { document.getElementById('searchInput').value=''; document.getElementById('searchClear').style.display='none'; state.currentSearch=''; renderProducts(); }

function openProduct(id) {
  const p = state.products.find(x=>x.id===id); if(!p) return;
  state.drawerProduct = p; state.drawerQty = 1;
  const resolvedImage = resolveProductImageByName(p.nome, p.image);
  let extrasHtml = '';
  if (Array.isArray(p.extras) && p.extras.length) {
    extrasHtml = `<div style="margin-bottom:12px"><strong>Adicionais</strong><div style="display:flex;flex-direction:column;gap:8px;margin-top:8px">${p.extras.map(e=>`<label style="display:flex;align-items:center;gap:8px"><input type=\"checkbox\" data-extra-id=\"${e.id}\" data-extra-price=\"${Number(e.price||0)}\" onchange=\"toggleDrawerExtra('${e.id}')\"/> <span style=\"font-weight:700\">${escapeHtml(e.label)}</span> <small style=\"margin-left:8px;color:var(--muted)\">+ R$ ${Number(e.price||0).toFixed(2).replace('.',',')}</small></label>`).join('')}</div></div>`;
  }

  const notesHtml = `<div style=\"margin-bottom:12px\"><label style=\"font-weight:700;margin-bottom:6px;display:block\">Observa&ccedil;&otilde;es</label><textarea id=\"drawerNotes\" placeholder=\"Ex: sem cebola, ponto mal passado...\" rows=\"2\" style=\"width:100%;padding:10px;border-radius:10px;border:2px solid rgba(0,0,0,0.06);background:var(--cream)\"></textarea></div>`;

  // build drawer content with image preview if available
  const imgHtml = resolvedImage ? `<div class="drawer-img" style="background-image:url('${escapeHtml(resolvedImage)}')"></div>` : '';
  document.getElementById('drawerContent').innerHTML = `
    ${imgHtml}
    <span class="drawer-emoji">${!resolvedImage ? p.emoji : ''}</span>
    <div class="drawer-name">${p.nome}</div>
    <div class="drawer-desc">${p.descricao||'Sem descricao.'}</div>
    <div class="drawer-price">R$ ${p.preco.toFixed(2).replace('.',',')}</div>
    ${extrasHtml}
    ${notesHtml}
    ${p.estoque>0?`<div class="drawer-qty"><button class="drawer-qty-btn" onclick="changeDrawerQty(-1)">-</button><span class="drawer-qty-num" id="drawerQtyNum">1</span><button class="drawer-qty-btn" onclick="changeDrawerQty(1)">+</button></div><button class="btn-primary" onclick="addFromDrawer()">Adicionar · R$ <span id="drawerTotal">${p.preco.toFixed(2).replace('.',',')}</span></button>`:`<div style="text-align:center;padding:16px;color:var(--danger);font-weight:700">Produto esgotado</div>`}`;
  // reset drawer extras and compute initial total
  state.drawerExtras = [];
  computeDrawerTotal();
  document.getElementById('drawerOverlay').classList.add('open');
  document.getElementById('productDrawer').classList.add('open');
}
function changeDrawerQty(d) {
  state.drawerQty = Math.max(1, state.drawerQty + d);
  const num = document.getElementById('drawerQtyNum'); if (num) num.textContent = state.drawerQty;
  computeDrawerTotal();
}

function toggleDrawerExtra(extraId) {
  state.drawerExtras = state.drawerExtras || [];
  const idx = state.drawerExtras.indexOf(extraId);
  if (idx >= 0) state.drawerExtras.splice(idx, 1);
  else state.drawerExtras.push(extraId);
  computeDrawerTotal();
}

function computeDrawerExtrasTotal() {
  const p = state.drawerProduct;
  if (!p || !Array.isArray(p.extras)) return 0;
  const selected = state.drawerExtras || [];
  let sum = 0;
  for (const ex of p.extras) {
    if (selected.includes(ex.id)) sum += Number(ex.price || 0);
  }
  return sum;
}

function computeDrawerTotal() {
  const p = state.drawerProduct;
  if (!p) return;
  const qty = Math.max(1, state.drawerQty || 1);
  const extras = computeDrawerExtrasTotal();
  const total = (Number(p.preco || 0) + extras) * qty;
  const el = document.getElementById('drawerTotal'); if (el) el.textContent = total.toFixed(2).replace('.',',');
}

function addFromDrawer() {
  const p = state.drawerProduct;
  if (!p) return;
  const notes = (document.getElementById('drawerNotes')?.value || '').trim();
  const selectedExtras = (state.drawerExtras || []).slice();
  const extras = (p.extras || []).filter(e => selectedExtras.includes(e.id)).map(e => ({ id: e.id, label: e.label, price: Number(e.price||0) }));
  const options = { extras, notes };
  addToCart(p.id, state.drawerQty || 1, options);
  // reset drawer extras
  state.drawerExtras = [];
  closeDrawer();
}
function closeDrawer() { document.getElementById('drawerOverlay').classList.remove('open'); document.getElementById('productDrawer').classList.remove('open'); }
function quickAdd(id) { addToCart(id, 1); }

function addToCart(id, qty=1, options = {}) {
  const p = state.products.find(x=>x.id===id); if(!p) return;
  if(p.estoque<=0){showToast('Produto esgotado!','error');return;}
  const optLabel = options && options.extras ? options.extras.map(e=>e.label).join(', ') : '';
  const ex = state.cart.find(x=>x.id===id && JSON.stringify(x.options||{})===JSON.stringify(options));
  if(ex) ex.qty+=qty;
  else state.cart.push({rowId: String(Date.now()) + '-' + Math.random().toString(36).slice(2), id,qty,nome:p.nome,categoria:p.categoria,preco:p.preco,emoji:p.emoji,options: options});
  saveCart(); updateCartCount();
  showToast(`${p.emoji} ${p.nome} adicionado!`,'success');
  const btn=document.getElementById('cartBtn');
  if(btn){ btn.style.transform='scale(1.08)'; setTimeout(()=>btn.style.transform='scale(1)',180); }
}
function removeFromCart(rowId) {
  // try match by rowId first, fallback to id
  state.cart = state.cart.filter(x => (x.rowId ? x.rowId !== rowId : x.id !== rowId));
  saveCart(); updateCartCount(); renderCartPage();
}
function changeCartQty(rowId, d) {
  let i = state.cart.find(x => x.rowId && x.rowId === rowId);
  if (!i) i = state.cart.find(x => x.id === rowId);
  if (!i) return;
  i.qty = Math.max(0, i.qty + d);
  if (i.qty === 0) removeFromCart(i.rowId || i.id);
  else { saveCart(); renderCartPage(); }
}
function clearCart() { if(!state.cart.length)return; state.cart=[]; saveCart(); updateCartCount(); renderCartPage(); }
function saveCart() { /* persistencia local removida */ }
function updateCartCount() { document.getElementById('cartCount').textContent = state.cart.reduce((s,x)=>s+x.qty,0); }
function getCartSubtotal() {
  return state.cart.reduce((s, x) => {
    const base = Number(x.preco || 0) * Number(x.qty || 0);
    const extras = (x.options && Array.isArray(x.options.extras)) ? x.options.extras.reduce((se, ex) => se + Number(ex.price || 0), 0) * Number(x.qty || 0) : 0;
    return s + base + extras;
  }, 0);
}

function setInputIfEmpty(id, value) {
  const input = document.getElementById(id);
  if (!input) return;
  const next = String(value || '').trim();
  if (!next) return;
  if (!String(input.value || '').trim()) input.value = next;
}

async function reverseGeocode(lat, lon) {
  const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}&addressdetails=1&accept-language=pt-BR`;
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Falha no reverse geocode: ${res.status}`);
  return res.json();
}

async function autofillCheckoutAddressFromGeolocation() {
  const streetInput = document.getElementById('custStreet');
  const numberInput = document.getElementById('custNumber');
  const neighborhoodInput = document.getElementById('custNeighborhood');
  if (!streetInput || !numberInput || !neighborhoodInput) return;

  const hasManualAddress = String(streetInput.value || '').trim() && String(numberInput.value || '').trim() && String(neighborhoodInput.value || '').trim();
  if (hasManualAddress || state.geolocationTried) return;
  if (!navigator.geolocation) return;
  state.geolocationTried = true;

  navigator.geolocation.getCurrentPosition(async (position) => {
    try {
      const lat = position?.coords?.latitude;
      const lon = position?.coords?.longitude;
      const accuracy = Number(position?.coords?.accuracy || 0);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;

      const data = await reverseGeocode(lat, lon);
      const address = data?.address || {};
      const street = address.road || address.pedestrian || address.footway || address.path || address.cycleway || '';
      const number = address.house_number || '';
      const neighborhood = address.suburb || address.neighbourhood || address.city_district || address.quarter || '';
      const reference = data?.display_name || '';

      const isAccurate = Number.isFinite(accuracy) && accuracy > 0 && accuracy <= 70;
      if (isAccurate) {
        setInputIfEmpty('custStreet', street);
        setInputIfEmpty('custNumber', number);
        setInputIfEmpty('custNeighborhood', neighborhood);
        setInputIfEmpty('custReference', reference);
      } else {
        // Com baixa precisao, evita preencher rua/numero/bairro com dados errados.
        const approx = reference ? `Localizacao aproximada: ${reference}` : 'Localizacao aproximada detectada. Preencha o endereco manualmente.';
        setInputIfEmpty('custReference', approx);
        showToast('GPS com baixa precisao. Confirme o endereco manualmente.','error');
      }
    } catch (_err) {}
  }, () => {}, { enableHighAccuracy: true, timeout: 10000, maximumAge: 120000 });
}

function renderCartPage() {
  const items=document.getElementById('cartItems'), empty=document.getElementById('cartEmpty'), footer=document.getElementById('cartFooter');
  if(!state.cart.length){items.innerHTML='';empty.style.display='flex';empty.style.flexDirection='column';empty.style.alignItems='center';footer.style.display='none';return;}
  empty.style.display='none'; footer.style.display='block';
  items.innerHTML = state.cart.map(item=>{
    const extras = (item.options && Array.isArray(item.options.extras)) ? item.options.extras.map(e=>`${escapeHtml(e.label)}${e.price?` (+R$ ${Number(e.price).toFixed(2).replace('.',',')})`:''}`).join('<br/>') : '';
    const itemExtrasTotal = (item.options && Array.isArray(item.options.extras)) ? item.options.extras.reduce((s,e)=>s+Number(e.price||0),0) : 0;
    const itemTotal = (Number(item.preco||0) + itemExtrasTotal) * Number(item.qty||1);
    return `
    <div class="cart-item">
      <div class="cart-item-emoji">${item.emoji}</div>
      <div class="cart-item-info"><div class="cart-item-name">${escapeHtml(item.nome)}</div>
      ${extras?`<div style="font-size:12px;color:var(--muted);margin-top:6px">${extras}</div>`:''}
      ${item.options && item.options.notes ? `<div class="cart-item-notes">${escapeHtml(item.options.notes)}</div>` : ''}
      <div class="cart-item-price">R$ ${itemTotal.toFixed(2).replace('.',',')}</div></div>
      <div class="cart-item-qty">
        <button class="qty-btn" onclick="changeCartQty('${item.rowId || item.id}',-1)">-</button>
        <span class="qty-num">${item.qty}</span>
        <button class="qty-btn" onclick="changeCartQty('${item.rowId || item.id}',1)">+</button>
      </div>
    </div>`;
  }).join('');
  const sub=getCartSubtotal(), total=sub+CONFIG.DELIVERY_FEE;
  document.getElementById('cartSubtotal').textContent=`R$ ${sub.toFixed(2).replace('.',',')}`;
  document.getElementById('cartTotal').textContent=`R$ ${total.toFixed(2).replace('.',',')}`;
}

function goCheckout() {
  if(!state.cart.length){showToast('Carrinho vazio!','error');return;}
  if (state.location && !document.getElementById('custStreet').value.trim()) document.getElementById('custStreet').value = state.location;
  if (state.authUser && !document.getElementById('custName').value.trim()) document.getElementById('custName').value = state.authUser.displayName || '';
  autofillCheckoutAddressFromGeolocation();
  const sub=getCartSubtotal(), total=sub+CONFIG.DELIVERY_FEE;
  document.getElementById('checkoutSubtotal').textContent=`R$ ${sub.toFixed(2).replace('.',',')}`;
  document.getElementById('checkoutTotal').textContent=`R$ ${total.toFixed(2).replace('.',',')}`;
  showPage('pageCheckout');
}

function setupPaymentToggle() {
  document.querySelectorAll('input[name="payment"]').forEach(r=>r.addEventListener('change',()=>{
    document.getElementById('changeGroup').style.display = r.value==='dinheiro'?'flex':'none';
  }));
}

async function submitOrder() {
  const name=document.getElementById('custName').value.trim();
  const phone=document.getElementById('custPhone').value.trim();
  const street=document.getElementById('custStreet').value.trim();
  const number=document.getElementById('custNumber').value.trim();
  const neighborhood=document.getElementById('custNeighborhood').value.trim();
  if(!name||!phone||!street||!number||!neighborhood){showToast('Preencha os campos obrigatorios!','error');return;}
  const payment=document.querySelector('input[name="payment"]:checked').value;
  const change=document.getElementById('custChange').value.trim();
  const notes=document.getElementById('custNotes').value.trim();
  const complement=document.getElementById('custComplement').value.trim();
  const reference=document.getElementById('custReference').value.trim();
  const orderId='#'+Date.now().toString().slice(-5);
  const sub=getCartSubtotal(), total=sub+CONFIG.DELIVERY_FEE;
  const cleanAddress = sanitizeAddressText(`${street}, ${number}${complement ? ` - ${complement}` : ''} - ${neighborhood}`);
  const order = {
    id: orderId,
    email: state.authUser?.email || '',
    nome: name,
    telefone: phone,
    endereco: cleanAddress,
    pagamento: payment + (change?` (troco:${change})`:''),
    observacoes: notes,
    itens: state.cart.map(i => {
      const extras = (i.options && Array.isArray(i.options.extras)) ? ` (+${i.options.extras.map(e => e.label).join(', ')})` : '';
      return `${i.qty}x ${i.nome}${extras}`;
    }).join(', '),
    subtotal: sub.toFixed(2),
    total: total.toFixed(2),
    status: 'pending',
    data: new Date().toLocaleString('pt-BR'),
    acceptedAt: null,
    preparingAt: null,
    inRouteAt: null,
    deliveredAt: null,
    courierId: null,
    courierName: null,
    assignedAt: null,
    assignedBy: null,
    deliveredBy: null,
    deliveryTracking: {
      active: false,
      startedBy: null,
      lat: null,
      lng: null,
      accuracy: null,
      heading: null,
      speed: null,
      updatedAt: null
    }
  };

  try {
    const saved = await persistOrderRemote({
      name,
      phone,
      address: order.endereco,
      notes,
      payment,
      change,
      subtotal: sub,
      total,
      orderCode: orderId
    });
    if (saved && saved.id) {
      order.dbId = String(saved.id);
      if (saved.order_code) order.id = String(saved.order_code);
    }
  } catch (err) {
    console.error('Falha ao salvar pedido no Supabase:', err);
    showToast('Falha ao salvar pedido no banco. Tente novamente.', 'error');
    return;
  }

  await refreshOrdersFromStorage();
  showToast('Pedido salvo no banco!','success');

  const itemsList = state.cart.map(i => {
    const extras = (i.options && Array.isArray(i.options.extras)) ? ` (+${i.options.extras.map(e => e.label).join(', ')})` : '';
    const itemExtrasTotal = (i.options && Array.isArray(i.options.extras)) ? i.options.extras.reduce((s, e) => s + Number(e.price || 0), 0) : 0;
    const itemTotal = ((Number(i.preco || 0) + itemExtrasTotal) * i.qty).toFixed(2).replace('.',',');
    return `  â€¢ ${i.qty}x ${i.nome}${extras} â€” R$ ${itemTotal}`;
  }).join('\n');
  const locationLine = state.location ? `\n\u{1F4CD} *Local salvo:* ${state.location}` : '';
  const msg=`\u{1F37A} *${CONFIG.STORE_NAME}* â€” Novo Pedido ${orderId}\n\n\u{1F464} *Cliente:* ${name}\n\u{1F4F1} *WhatsApp:* ${phone}\n\n\u{1F4E6} *Itens:*\n${itemsList}\n\n\u{1F4CD} *Endereco:* ${order.endereco}${locationLine}\n\u{1F4B3} *Pagamento:* ${payment}${change?` (troco: ${change})`:''}\n${notes?`\u{1F4DD} *Obs:* ${notes}`:''}\n\n\u{1F4B0} *Subtotal:* R$ ${sub.toFixed(2).replace('.',',')}\n\u{1F6F5} *Entrega:* R$ 5,00\n\u{2705} *Total:* R$ ${total.toFixed(2).replace('.',',')}\n\n\u{1F553} ${order.data}`;

  state.cart=[]; saveCart(); updateCartCount();
  document.getElementById('successOrderId').textContent=orderId;
  document.getElementById('whatsappConfirm').href=`https://wa.me/${CONFIG.WHATSAPP_NUMBER}?text=${encodeURIComponent(msg)}`;
  showPage('pageSuccess');
}

function maskPhone(input) {
  let v=input.value.replace(/\D/g,'');
  if(v.length<=10) v=v.replace(/(\d{2})(\d{4})(\d{0,4})/,'($1) $2-$3');
  else v=v.replace(/(\d{2})(\d{5})(\d{0,4})/,'($1) $2-$3');
  input.value=v;
}
function getCurrentUserOrders() {
  if (isCurrentUserAdmin()) return state.orders;
  if (isCurrentUserCourier()) {
    const courierId = String(state.authUser?.courierId || '').trim();
    const courierEmail = normalizeText(state.authUser?.email || '');
    return state.orders.filter((order) => {
      const assignedId = String(order.courierId || '').trim();
      const assignedEmail = normalizeText(order.courierEmail || '');
      if (courierId && assignedId) return courierId === assignedId;
      return courierEmail && assignedEmail && courierEmail === assignedEmail;
    });
  }
  if (!state.authUser) return [];
  const userEmail = normalizeText(state.authUser.email || '');
  const userName = normalizeText(state.authUser.displayName || '');
  return state.orders.filter((order) => {
    const orderEmail = normalizeText(order.email || '');
    const orderName = normalizeText(order.nome || '');
    if (orderEmail) return orderEmail === userEmail;
    if (userName && orderName) return orderName === userName;
    return false;
  });
}

function findOrderByKey(orderKey) {
  const key = String(orderKey || '').trim();
  if (!key) return null;
  return state.orders.find((order) => getOrderKey(order) === key) || null;
}

function mergeOrderTrackingData(orderKey, remoteData = {}) {
  const idx = state.orders.findIndex((order) => getOrderKey(order) === String(orderKey || '').trim());
  if (idx < 0) return;
  const trackingSource = remoteData.deliveryTracking || remoteData;
  const status = normalizeOrderStatus(remoteData.status || state.orders[idx].status);
  state.orders[idx] = {
    ...state.orders[idx],
    status,
    acceptedAt: toIsoString(remoteData.acceptedAt || remoteData.accepted_at) || state.orders[idx].acceptedAt || null,
    preparingAt: toIsoString(remoteData.preparingAt || remoteData.preparing_at) || state.orders[idx].preparingAt || null,
    inRouteAt: toIsoString(remoteData.inRouteAt || remoteData.in_route_at) || state.orders[idx].inRouteAt || null,
    deliveredAt: toIsoString(remoteData.deliveredAt || remoteData.delivered_at) || state.orders[idx].deliveredAt || null,
    courierId: remoteData.courierId || remoteData.courier_id || state.orders[idx].courierId || null,
    courierName: remoteData.courierName || remoteData.courier_name || state.orders[idx].courierName || null,
    assignedAt: toIsoString(remoteData.assignedAt || remoteData.assigned_at) || state.orders[idx].assignedAt || null,
    assignedBy: remoteData.assignedBy || remoteData.assigned_by || state.orders[idx].assignedBy || null,
    deliveredBy: remoteData.deliveredBy || remoteData.delivered_by || state.orders[idx].deliveredBy || null,
    deliveryTracking: trackingSource && trackingSource.updated_at !== undefined
      ? normalizeTrackingRow(trackingSource)
      : getTrackingFromOrder(state.orders[idx])
  };
}

async function subscribeOrderRealtime(order) {
  const orderKey = getOrderKey(order);
  if (!orderKey || state.orderTrackingSubscriptions[orderKey]) return;
  state.orderTrackingSubscriptions[orderKey] = { local: true };
}

function unsubscribeOrderRealtime(orderKey) {
  const key = String(orderKey || '').trim();
  if (!key) return;
  delete state.orderTrackingSubscriptions[key];
}

function subscribeCurrentUserOrdersRealtime() {
  const orders = getCurrentUserOrders();
  orders.forEach((order) => {
    subscribeOrderRealtime(order).catch((err) => console.error('Falha no subscribe do pedido:', err));
  });
}

function subscribeAllOrdersRealtime() {
  state.orders.forEach((order) => {
    subscribeOrderRealtime(order).catch((err) => console.error('Falha no subscribe admin:', err));
  });
}

function renderOrdersCardsHtml(orders, showAddress = true) {
  return orders.map(o=>`
    <div class="order-card">
      <div class="order-card-header"><span class="order-id">${o.id}</span><span class="order-status-badge status-${normalizeOrderStatus(o.status)}">${getOrderStatusLabel(o.status)}</span></div>
      <div class="order-items-preview">${o.itens}</div>
      <div class="order-items-preview"><strong>Pagamento:</strong> ${o.pagamento || 'Nao informado'}</div>
      ${showAddress ? `<div class="order-items-preview"><strong>Endereco:</strong> ${sanitizeAddressText(o.endereco) || 'Nao informado'}</div>` : ''}
      ${(o.courierName || isCurrentUserAdmin() || isCurrentUserCourier()) ? `<div class="order-items-preview"><strong>Motoboy:</strong> ${escapeHtml(o.courierName || 'Nao atribuido')}</div>` : ''}
      <div style="display:flex;justify-content:space-between;align-items:center"><span class="order-total">R$ ${o.total}</span><span class="order-date">${o.data}</span></div>
      <div class="order-action-row"><button class="btn-secondary" type="button" onclick='openOrderDetails("${escapeHtml(getOrderKey(o))}")'>Ver detalhes</button></div>
    </div>`).join('');
}
function renderOrdersList() {
  const list=document.getElementById('ordersList');
  refreshOrdersFromStorage().finally(() => {
  const orders = getCurrentUserOrders();
  if(!orders.length){list.innerHTML='<div class="empty-state"><div class="empty-icon">\u{1F4CB}</div><p>Nenhum pedido ainda</p></div>';return;}
  list.innerHTML = renderOrdersCardsHtml(orders, true);
  subscribeCurrentUserOrdersRealtime();
  });
}

function renderProfileOrders() {
  const list = document.getElementById('profileOrdersList');
  if (!list) return;
  refreshOrdersFromStorage().finally(() => {
  const orders = getCurrentUserOrders();
  if (!orders.length) {
    list.innerHTML = '<div class="empty-state"><div class="empty-icon">\u{1F4CB}</div><p>Voce ainda nao fez pedidos</p></div>';
    return;
  }
  list.innerHTML = renderOrdersCardsHtml(orders, true);
  subscribeCurrentUserOrdersRealtime();
  });
}

function renderTrackingMap(containerId, lat, lng, mapRefName, options = {}) {
  const creator = window.OrderTrackingMap && typeof window.OrderTrackingMap.create === 'function'
    ? window.OrderTrackingMap.create
    : null;
  if (!creator || !Number.isFinite(lat) || !Number.isFinite(lng)) return;
  if (!state[mapRefName]) {
    state[mapRefName] = creator({ containerId, zoom: 16 });
    state[mapRefName].mount({ lat, lng }, options);
    return;
  }
  state[mapRefName].update({ lat, lng }, options);
}

function teardownMap(mapRefName) {
  if (state[mapRefName]) {
    try { state[mapRefName].destroy(); } catch (_err) {}
    state[mapRefName] = null;
  }
}

function openOrderDetails(orderKey) {
  const key = String(orderKey || '').trim();
  if (!key) return;
  state.selectedOrderKey = key;
  state.selectedOrderReturnPage = document.getElementById('pageProfile')?.classList.contains('active') ? 'pageProfile' : 'pageOrders';
  renderOrderDetailsPage(key);
  showPage('pageOrderDetails');
}

function backFromOrderDetails() {
  if (state.selectedOrderKey) unsubscribeOrderRealtime(state.selectedOrderKey);
  teardownMap('orderDetailsMap');
  const target = state.selectedOrderReturnPage || 'pageOrders';
  showPage(target);
}

function renderOrderDetailsPage(orderKey) {
  const key = String(orderKey || '').trim();
  const container = document.getElementById('orderDetailsContent');
  if (!container) return;
  const order = findOrderByKey(key);

  if (!order) {
    teardownMap('orderDetailsMap');
    container.innerHTML = '<div class="empty-state"><div class="empty-icon">\u{1F6AB}</div><p>Pedido nao encontrado</p></div>';
    return;
  }

  subscribeOrderRealtime(order).catch((err) => console.error('Falha no realtime do pedido:', err));
  const status = normalizeOrderStatus(order.status);
  const tracking = getTrackingFromOrder(order);
  const hasLocation = Number.isFinite(tracking.lat) && Number.isFinite(tracking.lng);
  const needFreshLayout = container.dataset.orderKey !== key || !container.querySelector('#orderDetailsStatusBadge');
  if (needFreshLayout) {
    teardownMap('orderDetailsMap');
    container.dataset.orderKey = key;
    container.innerHTML = `
      <div class="form-section">
        <div class="order-card-header"><span class="order-id" id="orderDetailsOrderId"></span><span class="order-status-badge" id="orderDetailsStatusBadge"></span></div>
        <div class="order-items-preview"><strong>Cliente:</strong> <span id="orderDetailsCustomer"></span></div>
        <div class="order-items-preview"><strong>Endereco:</strong> <span id="orderDetailsAddress"></span></div>
        <div class="order-items-preview"><strong>Motoboy:</strong> <span id="orderDetailsCourier"></span></div>
        <div class="order-items-preview"><strong>Itens:</strong> <span id="orderDetailsItems"></span></div>
        <div class="order-items-preview"><strong>Total:</strong> R$ <span id="orderDetailsTotal"></span></div>
      </div>
      <div class="tracking-box" id="orderDetailsTrackingBox" style="display:none">
        <div class="tracking-title">Pedido a caminho</div>
        <div class="tracking-status" id="orderDetailsTrackingState"></div>
        <div class="tracking-meta">Ultima atualizacao: <span id="orderDetailsTrackingUpdated">--</span></div>
        <div id="orderDetailsMap" class="tracking-map" style="display:none"></div>
        <div class="tracking-status" id="orderDetailsTrackingWaiting" style="display:none">Aguardando localizacao da entrega</div>
      </div>
    `;
  }

  const orderIdEl = document.getElementById('orderDetailsOrderId');
  const badgeEl = document.getElementById('orderDetailsStatusBadge');
  const customerEl = document.getElementById('orderDetailsCustomer');
  const addressEl = document.getElementById('orderDetailsAddress');
  const courierEl = document.getElementById('orderDetailsCourier');
  const itemsEl = document.getElementById('orderDetailsItems');
  const totalEl = document.getElementById('orderDetailsTotal');
  const trackingBoxEl = document.getElementById('orderDetailsTrackingBox');
  const trackingStateEl = document.getElementById('orderDetailsTrackingState');
  const trackingUpdatedEl = document.getElementById('orderDetailsTrackingUpdated');
  const mapEl = document.getElementById('orderDetailsMap');
  const waitingEl = document.getElementById('orderDetailsTrackingWaiting');

  if (orderIdEl) orderIdEl.textContent = order.id || '';
  if (badgeEl) {
    badgeEl.className = `order-status-badge status-${status}`;
    badgeEl.textContent = getOrderStatusLabel(status);
  }
  if (customerEl) customerEl.textContent = order.nome || 'Nao informado';
  if (addressEl) addressEl.textContent = sanitizeAddressText(order.endereco) || 'Nao informado';
  if (courierEl) courierEl.textContent = order.courierName || 'Nao atribuido';
  if (itemsEl) itemsEl.textContent = order.itens || 'Sem itens';
  if (totalEl) totalEl.textContent = order.total || '0,00';

  if (trackingBoxEl) trackingBoxEl.style.display = status === 'in_route' ? 'block' : 'none';
  if (trackingStateEl) trackingStateEl.textContent = tracking.active ? 'Rastreamento ativo' : 'Aguardando localizacao da entrega';
  if (trackingUpdatedEl) trackingUpdatedEl.textContent = formatDateTime(tracking.updatedAt);

  if (status === 'in_route' && hasLocation) {
    if (mapEl) mapEl.style.display = 'block';
    if (waitingEl) waitingEl.style.display = 'none';
    setTimeout(() => renderTrackingMap('orderDetailsMap', tracking.lat, tracking.lng, 'orderDetailsMap', { withMarker: true }), 20);
  } else {
    if (mapEl) mapEl.style.display = 'none';
    if (waitingEl) waitingEl.style.display = status === 'in_route' ? 'block' : 'none';
    teardownMap('orderDetailsMap');
  }
}

function getAdminTrackingStatusMessage() {
  if (state.adminTrackingError) return state.adminTrackingError;
  if (!navigator.geolocation) return 'Localizacao nao suportada';
  if (state.adminTrackingWatchId != null) return 'Rastreamento ativo';
  return 'Aguardando localizacao';
}

async function openAdminTrackingPage(orderKey) {
  const key = String(orderKey || '').trim();
  if (!key) return;
  const order = findOrderByKey(key);
  const courierCanAccess = isCurrentUserCourier()
    && order
    && String(order.courierId || '').trim()
    && String(order.courierId || '').trim() === String(state.authUser?.courierId || '').trim();
  if (!isCurrentUserAdmin() && !courierCanAccess) {
    showToast('Sem permissao para rastrear este pedido.', 'error');
    return;
  }
  state.adminTrackingOrderKey = key;
  state.adminTrackingError = '';
  if (order) await ensureOrderTrackingRow(order);
  renderAdminTrackingPage(key);
  showPage('pageAdminTracking');
}

function backFromAdminTracking() {
  if (state.adminTrackingOrderKey) unsubscribeOrderRealtime(state.adminTrackingOrderKey);
  stopAdminTracking({ keepStatus: true });
  teardownMap('adminTrackingMap');
  showPage(isCurrentUserCourier() ? 'pageCourier' : 'pageOrders');
}

function renderAdminTrackingPage(orderKey) {
  const key = String(orderKey || '').trim();
  const container = document.getElementById('adminTrackingContent');
  if (!container) return;
  const order = findOrderByKey(key);

  if (!order) {
    teardownMap('adminTrackingMap');
    container.innerHTML = '<div class="empty-state"><div class="empty-icon">\u{1F6AB}</div><p>Pedido nao encontrado</p></div>';
    return;
  }

  subscribeOrderRealtime(order).catch((err) => console.error('Falha no realtime do admin:', err));
  const tracking = getTrackingFromOrder(order);
  const hasLocation = Number.isFinite(tracking.lat) && Number.isFinite(tracking.lng);
  const status = normalizeOrderStatus(order.status);
  const needFreshLayout = container.dataset.orderKey !== key || !container.querySelector('#adminTrackingStatusBadge');
  if (needFreshLayout) {
    teardownMap('adminTrackingMap');
    container.dataset.orderKey = key;
    container.innerHTML = `
      <div class="form-section">
        <div class="order-card-header"><span class="order-id" id="adminTrackingOrderId"></span><span class="order-status-badge" id="adminTrackingStatusBadge"></span></div>
        <div class="order-items-preview"><strong>Cliente:</strong> <span id="adminTrackingCustomer"></span></div>
        <div class="order-items-preview"><strong>Endereco:</strong> <span id="adminTrackingAddress"></span></div>
        <div class="order-items-preview"><strong>Motoboy:</strong> <span id="adminTrackingCourier"></span></div>
      </div>
      <div class="tracking-box">
        <div class="tracking-title">Rastreamento em tempo real</div>
        <div class="tracking-status" id="adminTrackingStatusText"></div>
        <div class="tracking-meta">Ultima atualizacao: <span id="adminTrackingUpdated">--</span></div>
        <div class="tracking-meta">Precisao: <span id="adminTrackingAccuracy">--</span></div>
        <div id="adminTrackingMap" class="tracking-map" style="display:none"></div>
        <div class="tracking-status" id="adminTrackingWaiting" style="display:none">Aguardando localizacao</div>
        <div class="tracking-error" id="adminTrackingErrorBox" style="display:none"></div>
        <div class="tracking-controls">
          <button type="button" class="btn-primary" onclick="startAdminTracking()">Iniciar envio</button>
          <button type="button" class="btn-secondary" onclick="stopAdminTracking()">Parar envio</button>
        </div>
        <div class="tracking-inline-actions">
          <button type="button" class="btn-primary" onclick="finishDeliveryFromTracking()">Finalizar entrega</button>
        </div>
      </div>
    `;
  }

  const orderIdEl = document.getElementById('adminTrackingOrderId');
  const badgeEl = document.getElementById('adminTrackingStatusBadge');
  const customerEl = document.getElementById('adminTrackingCustomer');
  const addressEl = document.getElementById('adminTrackingAddress');
  const courierEl = document.getElementById('adminTrackingCourier');
  const statusTextEl = document.getElementById('adminTrackingStatusText');
  const updatedEl = document.getElementById('adminTrackingUpdated');
  const accuracyEl = document.getElementById('adminTrackingAccuracy');
  const mapEl = document.getElementById('adminTrackingMap');
  const waitingEl = document.getElementById('adminTrackingWaiting');
  const errorBoxEl = document.getElementById('adminTrackingErrorBox');

  if (orderIdEl) orderIdEl.textContent = order.id || '';
  if (badgeEl) {
    badgeEl.className = `order-status-badge status-${status}`;
    badgeEl.textContent = getOrderStatusLabel(order.status);
  }
  if (customerEl) customerEl.textContent = order.nome || 'Nao informado';
  if (addressEl) addressEl.textContent = sanitizeAddressText(order.endereco) || 'Nao informado';
  if (courierEl) courierEl.textContent = order.courierName || 'Nao atribuido';
  if (statusTextEl) statusTextEl.textContent = getAdminTrackingStatusMessage();
  if (updatedEl) updatedEl.textContent = formatDateTime(tracking.updatedAt);
  if (accuracyEl) accuracyEl.textContent = Number.isFinite(tracking.accuracy) ? `${Math.round(tracking.accuracy)} m` : '--';

  if (errorBoxEl) {
    if (state.adminTrackingError) {
      errorBoxEl.style.display = 'block';
      errorBoxEl.textContent = state.adminTrackingError;
    } else {
      errorBoxEl.style.display = 'none';
      errorBoxEl.textContent = '';
    }
  }

  const previewPos = hasLocation
    ? { lat: tracking.lat, lng: tracking.lng }
    : (state.lastAdminLivePosition || null);
  const previewHasMarker = hasLocation || !!state.lastAdminLivePosition;
  if (previewPos) {
    if (mapEl) mapEl.style.display = 'block';
    if (waitingEl) waitingEl.style.display = hasLocation ? 'none' : 'block';
    setTimeout(() => renderTrackingMap('adminTrackingMap', previewPos.lat, previewPos.lng, 'adminTrackingMap', { withMarker: previewHasMarker }), 20);
  } else {
    if (mapEl) mapEl.style.display = 'none';
    if (waitingEl) waitingEl.style.display = 'block';
    teardownMap('adminTrackingMap');
  }
}

async function ensureOrderTrackingRow(order) {
  if (!order || !order.dbId) return order;
  const client = initRemoteClient();
  if (!client) return order;
  const payload = {
    order_id: order.dbId,
    active: false,
    courier_id: order.courierId || null,
    updated_at: new Date().toISOString()
  };
  const { error } = await client.from('order_tracking').upsert(payload, { onConflict: 'order_id' });
  if (error) console.error('Falha ao garantir tracking row:', error);
  return order;
}

async function pushTrackingLocation(order, coords) {
  if (!order || !order.dbId) throw new Error('Pedido sem id valido.');
  const client = initRemoteClient();
  if (!client) throw new Error('Supabase nao configurado.');
  const normalized = normalizeTrackingCoordinates(
    parseNullableNumber(coords.latitude),
    parseNullableNumber(coords.longitude)
  );
  if (!Number.isFinite(normalized.lat) || !Number.isFinite(normalized.lng)) {
    throw new Error('LOCALIZACAO_INVALIDA');
  }
  const payload = {
    order_id: order.dbId,
    active: true,
    startedBy: state.authUser?.email || null,
    courierId: order.courierId || null,
    lat: normalized.lat,
    lng: normalized.lng,
    accuracy: Number.isFinite(coords.accuracy) ? coords.accuracy : null,
    heading: Number.isFinite(coords.heading) ? coords.heading : null,
    speed: Number.isFinite(coords.speed) ? coords.speed : null,
    updated_at: new Date().toISOString()
  };
  const { error } = await client.from('order_tracking').upsert({
    order_id: payload.order_id,
    active: payload.active,
    started_by: payload.startedBy,
    courier_id: payload.courierId,
    lat: payload.lat,
    lng: payload.lng,
    accuracy: payload.accuracy,
    heading: payload.heading,
    speed: payload.speed,
    updated_at: payload.updated_at
  }, { onConflict: 'order_id' });
  if (error) throw error;
  return {
    active: payload.active,
    startedBy: payload.startedBy,
    lat: payload.lat,
    lng: payload.lng,
    accuracy: payload.accuracy,
    heading: payload.heading,
    speed: payload.speed,
    updatedAt: payload.updated_at
  };
}

async function startAdminTracking() {
  const order = findOrderByKey(state.adminTrackingOrderKey);
  if (!order) {
    state.adminTrackingError = 'Pedido nao encontrado.';
    renderAdminTrackingPage(state.adminTrackingOrderKey);
    return;
  }
  if (!navigator.geolocation) {
    state.adminTrackingError = 'Localizacao nao suportada';
    renderAdminTrackingPage(state.adminTrackingOrderKey);
    return;
  }
  if (state.adminTrackingWatchId != null) {
    renderAdminTrackingPage(state.adminTrackingOrderKey);
    return;
  }

  const permissionState = await getGeolocationPermissionState();
  if (permissionState === 'denied') {
    state.adminTrackingError = 'Permissao de localizacao negada. Habilite no navegador para enviar sua localizacao real.';
    renderAdminTrackingPage(state.adminTrackingOrderKey);
    return;
  }

  state.adminTrackingError = '';
  state.lastTrackingSentPosition = null;
  state.lastTrackingSentAt = 0;

  state.lastAdminLivePosition = null;
  mergeOrderTrackingData(getOrderKey(order), {
    status: normalizeOrderStatus(order.status),
    deliveryTracking: {
      ...getTrackingFromOrder(order),
      active: true,
      lat: null,
      lng: null,
      accuracy: null,
      updatedAt: new Date().toISOString()
    }
  });
  renderAdminTrackingPage(state.adminTrackingOrderKey);

  try {
    const oneShotPosition = await new Promise((resolve, reject) => {
      navigator.geolocation.getCurrentPosition(resolve, reject, {
        enableHighAccuracy: true,
        maximumAge: 0,
        timeout: 12000
      });
    });
    const oneShot = normalizeTrackingCoordinates(
      parseNullableNumber(oneShotPosition && oneShotPosition.coords ? oneShotPosition.coords.latitude : null),
      parseNullableNumber(oneShotPosition && oneShotPosition.coords ? oneShotPosition.coords.longitude : null)
    );
    const oneShotAccuracy = parseNullableNumber(oneShotPosition && oneShotPosition.coords ? oneShotPosition.coords.accuracy : null);
    if (Number.isFinite(oneShot.lat) && Number.isFinite(oneShot.lng)) {
      state.lastAdminLivePosition = { lat: oneShot.lat, lng: oneShot.lng };
      mergeOrderTrackingData(getOrderKey(order), {
        status: normalizeOrderStatus(order.status),
        deliveryTracking: {
          ...getTrackingFromOrder(order),
          active: true,
          lat: oneShot.lat,
          lng: oneShot.lng,
          accuracy: oneShotAccuracy,
          updatedAt: new Date().toISOString()
        }
      });
      renderAdminTrackingPage(state.adminTrackingOrderKey);
    }
    if (Number.isFinite(oneShotAccuracy) && oneShotAccuracy > TRACKING_MAX_ACCEPTABLE_ACCURACY_M) {
      state.adminTrackingError = `Precisao baixa (${Math.round(oneShotAccuracy)}m). Ative GPS de alta precisao e aguarde.`;
      renderAdminTrackingPage(state.adminTrackingOrderKey);
    }
  } catch (error) {
    if (error?.code === 1) {
      state.adminTrackingError = 'Permissao negada. Habilite a localizacao no navegador para continuar.';
      renderAdminTrackingPage(state.adminTrackingOrderKey);
      return;
    }
    state.adminTrackingError = 'Aguardando permissao/localizacao precisa...';
    renderAdminTrackingPage(state.adminTrackingOrderKey);
  }

  state.adminTrackingWatchId = navigator.geolocation.watchPosition(async (position) => {
    try {
      const immediate = normalizeTrackingCoordinates(
        parseNullableNumber(position.coords.latitude),
        parseNullableNumber(position.coords.longitude)
      );
      const immediateAccuracy = parseNullableNumber(position.coords.accuracy);
      if (Number.isFinite(immediate.lat) && Number.isFinite(immediate.lng)) {
        state.lastAdminLivePosition = { lat: immediate.lat, lng: immediate.lng };
        mergeOrderTrackingData(getOrderKey(order), {
          status: 'in_route',
          deliveryTracking: {
            active: true,
            startedBy: state.authUser?.email || null,
            lat: immediate.lat,
            lng: immediate.lng,
            accuracy: immediateAccuracy,
            heading: position.coords.heading,
            speed: position.coords.speed,
            updatedAt: new Date().toISOString()
          }
        });
        renderAdminTrackingPage(state.adminTrackingOrderKey);
      }
      if (Number.isFinite(immediateAccuracy) && immediateAccuracy > TRACKING_MAX_ACCEPTABLE_ACCURACY_M) {
        state.adminTrackingError = `Precisao baixa (${Math.round(immediateAccuracy)}m). Aguarde melhorar o GPS.`;
      } else {
        state.adminTrackingError = '';
      }
      renderAdminTrackingPage(state.adminTrackingOrderKey);
      if (!shouldSendTrackingUpdate(immediate)) return;
      if (normalizeOrderStatus(order.status) !== 'in_route') {
        await updateOrderStatus(getOrderKey(order), 'in_route', { silent: true, fromTrackingPage: true });
      }
      const trackingData = await pushTrackingLocation(order, position.coords);
      state.lastTrackingSentPosition = { lat: immediate.lat, lng: immediate.lng };
      state.lastTrackingSentAt = Date.now();
      mergeOrderTrackingData(getOrderKey(order), {
        status: 'in_route',
        deliveryTracking: trackingData
      });
      renderAdminTrackingPage(state.adminTrackingOrderKey);
    } catch (err) {
      console.error('Falha ao enviar localizacao:', err);
      if (String(err && err.message || '').includes('LOCALIZACAO_INVALIDA')) state.adminTrackingError = 'Nao foi possivel ler sua localizacao.';
      else state.adminTrackingError = 'Falha ao atualizar localizacao.';
      renderAdminTrackingPage(state.adminTrackingOrderKey);
    }
  }, (error) => {
    if (error?.code === 1) state.adminTrackingError = 'Permissao negada';
    else state.adminTrackingError = 'Falha ao obter localizacao.';
    renderAdminTrackingPage(state.adminTrackingOrderKey);
  }, {
    enableHighAccuracy: true,
    maximumAge: 3000,
    timeout: 15000
  });
  renderAdminTrackingPage(state.adminTrackingOrderKey);
}

async function stopAdminTracking(options = {}) {
  if (state.adminTrackingWatchId != null) {
    navigator.geolocation.clearWatch(state.adminTrackingWatchId);
    state.adminTrackingWatchId = null;
  }
  state.lastAdminLivePosition = null;
  state.lastTrackingSentPosition = null;
  state.lastTrackingSentAt = 0;
  const order = findOrderByKey(state.adminTrackingOrderKey);
  if (!order) return;
  if (options.keepStatus) {
    renderAdminTrackingPage(state.adminTrackingOrderKey);
    return;
  }
  const client = initRemoteClient();
  if (client && order.dbId) {
    try {
      await client.from('order_tracking').upsert({
        order_id: order.dbId,
        active: false,
        courier_id: order.courierId || null,
        updated_at: new Date().toISOString()
      }, { onConflict: 'order_id' });
    } catch (err) {
      console.error('Falha ao parar tracking no banco:', err);
    }
  }
  await refreshOrdersFromStorage();
  renderAdminTrackingPage(state.adminTrackingOrderKey);
}

async function finishDeliveryFromTracking() {
  const orderKey = state.adminTrackingOrderKey;
  await stopAdminTracking();
  await updateOrderStatus(orderKey, 'delivered', { fromTrackingPage: true });
  showToast('Entrega finalizada.', 'success');
  if (orderKey) unsubscribeOrderRealtime(orderKey);
  teardownMap('adminTrackingMap');
  showPage('pageOrders');
}

function showPage(id) {
  closeAccountMenu();
  if (id !== 'pageAdminTracking') {
    teardownMap('adminTrackingMap');
  }
  if (id !== 'pageOrderDetails') {
    teardownMap('orderDetailsMap');
  }
  document.querySelectorAll('.page').forEach(p=>p.classList.remove('active'));
  document.getElementById(id).classList.add('active');
  document.querySelectorAll('.nav-item').forEach(n=>n.classList.remove('active'));
  if(id==='pageHome') document.getElementById('navHome').classList.add('active');
  if(id==='pageCart'){document.getElementById('navCart').classList.add('active');renderCartPage();}
  if(id==='pageOrders'){document.getElementById('navOrders').classList.add('active');renderOrdersList();subscribeCurrentUserOrdersRealtime();}
  if (id === 'pageCourier') { renderCourierOrdersPage(); subscribeCurrentUserOrdersRealtime(); }
  if(id==='pageProfile'){renderProfilePanel();renderProfileOrders();}
  if (id === 'pageOrderDetails' && state.selectedOrderKey) renderOrderDetailsPage(state.selectedOrderKey);
  if (id === 'pageAdminTracking' && state.adminTrackingOrderKey) renderAdminTrackingPage(state.adminTrackingOrderKey);
}
function goHome(){showPage('pageHome');}
function openCart(){showPage('pageCart');}
function openOrders(){showPage('pageOrders');}
function openCourierPanel() {
  if (!isCurrentUserCourier() && !isCurrentUserAdmin()) {
    showToast('Acesso restrito para entregador.', 'error');
    return;
  }
  showPage('pageCourier');
}

function getCourierOrdersForCurrentUser() {
  const allOrders = Array.isArray(state.orders) ? state.orders : [];
  if (isCurrentUserAdmin()) return allOrders.filter((order) => normalizeOrderStatus(order.status) !== 'pending');
  if (!isCurrentUserCourier()) return [];
  const courierId = String(state.authUser?.courierId || '').trim();
  const courierEmail = normalizeText(state.authUser?.email || '');
  return allOrders.filter((order) => {
    const orderCourierId = String(order.courierId || '').trim();
    const orderCourierEmail = normalizeText(order.courierEmail || '');
    if (courierId && orderCourierId) return courierId === orderCourierId;
    return courierEmail && orderCourierEmail && courierEmail === orderCourierEmail;
  });
}

function renderCourierOrdersPage() {
  const list = document.getElementById('courierOrdersList');
  if (!list) return;
  const orders = getCourierOrdersForCurrentUser();
  if (!orders.length) {
    list.innerHTML = '<div class="empty-state"><div class="empty-icon">\u{1F6F5}</div><p>Nenhuma entrega atribuida.</p></div>';
    return;
  }
  list.innerHTML = orders.map((order) => {
    const status = normalizeOrderStatus(order.status);
    const orderKey = getOrderKey(order);
    return `
      <div class="order-card">
        <div class="order-card-header"><span class="order-id">${escapeHtml(order.id || '')}</span><span class="order-status-badge status-${status}">${getOrderStatusLabel(status)}</span></div>
        <div class="order-items-preview"><strong>Cliente:</strong> ${escapeHtml(order.nome || '--')}</div>
        <div class="order-items-preview"><strong>Endereco:</strong> ${escapeHtml(sanitizeAddressText(order.endereco) || '--')}</div>
        <div class="order-items-preview"><strong>Itens:</strong> ${escapeHtml(order.itens || '--')}</div>
        <div class="order-action-row" style="flex-wrap:wrap">
          ${status === 'preparing' ? `<button type="button" class="btn-primary" onclick='courierStartRoute("${escapeHtml(orderKey)}")'>Iniciar rota</button>` : ''}
          ${status === 'in_route' ? `<button type="button" class="btn-secondary" onclick='openAdminTrackingPage("${escapeHtml(orderKey)}")'>Abrir rastreamento</button>` : ''}
          ${status === 'in_route' ? `<button type="button" class="btn-primary" onclick='courierFinishDelivery("${escapeHtml(orderKey)}")'>Finalizar entrega</button>` : ''}
        </div>
      </div>
    `;
  }).join('');
}

async function courierStartRoute(orderKey) {
  const order = findOrderByKey(orderKey);
  if (!order) {
    showToast('Pedido nao encontrado.', 'error');
    return;
  }
  if (!isCurrentUserCourier() && !isCurrentUserAdmin()) {
    showToast('Acesso negado.', 'error');
    return;
  }
  if (isCurrentUserCourier()) {
    const courierId = String(state.authUser?.courierId || '').trim();
    if ((courierId && courierId !== String(order.courierId || '').trim()) && normalizeText(state.authUser?.email || '') !== normalizeText(order.courierEmail || '')) {
      showToast('Pedido nao atribuido a este motoboy.', 'error');
      return;
    }
  }
  await updateOrderStatus(orderKey, 'in_route');
  await openAdminTrackingPage(orderKey);
}

async function courierFinishDelivery(orderKey) {
  const order = findOrderByKey(orderKey);
  if (!order) {
    showToast('Pedido nao encontrado.', 'error');
    return;
  }
  if (isCurrentUserCourier()) {
    const courierId = String(state.authUser?.courierId || '').trim();
    if ((courierId && courierId !== String(order.courierId || '').trim()) && normalizeText(state.authUser?.email || '') !== normalizeText(order.courierEmail || '')) {
      showToast('Pedido nao atribuido a este motoboy.', 'error');
      return;
    }
  }
  await updateOrderStatus(orderKey, 'delivered');
  renderCourierOrdersPage();
}

function parseOrderDate(order) {
  if (!order || typeof order !== 'object') return null;
  const isoCandidates = [order.deliveredAt, order.inRouteAt, order.preparingAt, order.acceptedAt];
  for (const candidate of isoCandidates) {
    if (!candidate) continue;
    const dt = new Date(candidate);
    if (!Number.isNaN(dt.getTime())) return dt;
  }
  const raw = String(order.data || '').trim();
  if (!raw) return null;
  const match = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:,\s*(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (!match) return null;
  const day = Number(match[1]);
  const month = Number(match[2]) - 1;
  const year = Number(match[3]);
  const hour = Number(match[4] || 0);
  const minute = Number(match[5] || 0);
  const second = Number(match[6] || 0);
  const parsed = new Date(year, month, day, hour, minute, second);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function parseOrderAmount(order) {
  const total = parseMoneyValue(order && order.total);
  return Number.isFinite(total) ? total : 0;
}

function formatCurrencyBRL(value) {
  return Number(value || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function parseDateInputValue(value, isEnd = false) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const parts = raw.split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return null;
  const [year, month, day] = parts;
  return isEnd
    ? new Date(year, month - 1, day, 23, 59, 59, 999)
    : new Date(year, month - 1, day, 0, 0, 0, 0);
}

function onFinancialDateFilterChange() {
  const startEl = document.getElementById('financialStartDate');
  const endEl = document.getElementById('financialEndDate');
  state.financialStartDate = startEl ? String(startEl.value || '').trim() : '';
  state.financialEndDate = endEl ? String(endEl.value || '').trim() : '';
  renderAdminFinancialTab();
}

function resetFinancialDateFilter() {
  state.financialStartDate = '';
  state.financialEndDate = '';
  renderAdminFinancialTab();
}

function getFinancialMetrics(orders = [], options = {}) {
  const startFilter = parseDateInputValue(options.startDate, false);
  const endFilter = parseDateInputValue(options.endDate, true);
  const hasDateFilter = !!(options.startDate || options.endDate);
  const now = new Date();
  const currentYear = now.getFullYear();
  const currentMonth = now.getMonth();
  const todayKey = now.toISOString().slice(0, 10);
  const dailyMap = new Map();
  const paymentMap = new Map();

  let todayGross = 0;
  let monthGross = 0;
  let monthDelivered = 0;
  let monthOrders = 0;
  let monthDeliveredOrders = 0;
  let monthCancelledOrders = 0;

  (Array.isArray(orders) ? orders : []).forEach((order) => {
    const status = normalizeOrderStatus(order.status);
    const dt = parseOrderDate(order);
    if (!dt) return;
    const amount = parseOrderAmount(order);
    const isCancelled = status === 'cancelled';
    const isDelivered = status === 'delivered';
    const isCurrentMonth = dt.getFullYear() === currentYear && dt.getMonth() === currentMonth;
    const dayKey = dt.toISOString().slice(0, 10);
    const inSelectedRange = (!startFilter || dt >= startFilter) && (!endFilter || dt <= endFilter);

    if (isCurrentMonth) {
      if (isCancelled) {
        monthCancelledOrders += 1;
      } else {
        monthOrders += 1;
        monthGross += amount;
      }
      if (isDelivered) {
        monthDelivered += amount;
        monthDeliveredOrders += 1;
      }
    }

    if (isDelivered && dayKey === todayKey) {
      todayGross += amount;
    }

    const includeInBreakdown = hasDateFilter ? inSelectedRange : isCurrentMonth;
    if (!includeInBreakdown || !isDelivered) return;
    dailyMap.set(dayKey, (dailyMap.get(dayKey) || 0) + amount);
    const paymentKey = String(order.pagamento || 'Nao informado').split(' (')[0].trim() || 'Nao informado';
    paymentMap.set(paymentKey, (paymentMap.get(paymentKey) || 0) + amount);
  });

  const avgTicket = monthOrders > 0 ? (monthGross / monthOrders) : 0;
  const dailyRows = Array.from(dailyMap.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([dateKey, amount]) => ({
      dateKey,
      amount,
      label: new Date(`${dateKey}T00:00:00`).toLocaleDateString('pt-BR')
    }));
  const paymentRows = Array.from(paymentMap.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([label, amount]) => ({ label, amount }));

  const filteredOrders = (Array.isArray(orders) ? orders : []).filter((order) => {
    const status = normalizeOrderStatus(order.status);
    if (status !== 'delivered') return false;
    const dt = parseOrderDate(order);
    if (!dt) return false;
    return (!startFilter || dt >= startFilter) && (!endFilter || dt <= endFilter);
  });
  const filteredGross = filteredOrders.reduce((sum, order) => sum + parseOrderAmount(order), 0);
  const filteredDelivered = filteredOrders
    .filter((order) => normalizeOrderStatus(order.status) === 'delivered')
    .reduce((sum, order) => sum + parseOrderAmount(order), 0);
  const filteredOrdersCount = filteredOrders.length;
  const filteredAvgTicket = filteredOrdersCount > 0 ? filteredGross / filteredOrdersCount : 0;

  return {
    todayGross,
    monthGross,
    monthDelivered,
    monthOrders,
    monthDeliveredOrders,
    monthCancelledOrders,
    avgTicket,
    filteredGross,
    filteredDelivered,
    filteredOrdersCount,
    filteredAvgTicket,
    dailyRows,
    paymentRows,
    monthLabel: now.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' }),
    hasDateFilter
  };
}

function renderAdminFinancialTab() {
  const body = document.getElementById('adminBody');
  if (!body) return;
  const metrics = getFinancialMetrics(state.orders, {
    startDate: state.financialStartDate,
    endDate: state.financialEndDate
  });
  body.innerHTML = `
    <div class="admin-financial-wrap">
      <div class="admin-financial-head">
        <div class="admin-financial-title">Resumo financeiro · ${escapeHtml(metrics.monthLabel)}</div>
        <div class="admin-financial-sub">Use o calendário para filtrar o período.</div>
      </div>
      <div class="admin-financial-filter">
        <div class="admin-financial-filter-field">
          <label for="financialStartDate">De</label>
          <input id="financialStartDate" type="date" value="${escapeHtml(state.financialStartDate)}" onchange="onFinancialDateFilterChange()" />
        </div>
        <div class="admin-financial-filter-field">
          <label for="financialEndDate">Até</label>
          <input id="financialEndDate" type="date" value="${escapeHtml(state.financialEndDate)}" onchange="onFinancialDateFilterChange()" />
        </div>
        <button type="button" class="btn-secondary admin-financial-clear" onclick="resetFinancialDateFilter()">Limpar filtro</button>
      </div>
      <div class="admin-financial-grid">
        ${metrics.hasDateFilter
          ? `<div class="admin-financial-card"><div class="admin-financial-label">Giro no período</div><div class="admin-financial-value">${formatCurrencyBRL(metrics.filteredGross)}</div></div>
             <div class="admin-financial-card"><div class="admin-financial-label">Entregues no período</div><div class="admin-financial-value">${formatCurrencyBRL(metrics.filteredDelivered)}</div></div>
             <div class="admin-financial-card"><div class="admin-financial-label">Pedidos no período</div><div class="admin-financial-value">${metrics.filteredOrdersCount}</div></div>
             <div class="admin-financial-card"><div class="admin-financial-label">Ticket médio (período)</div><div class="admin-financial-value">${formatCurrencyBRL(metrics.filteredAvgTicket)}</div></div>`
          : `<div class="admin-financial-card"><div class="admin-financial-label">Giro hoje</div><div class="admin-financial-value">${formatCurrencyBRL(metrics.todayGross)}</div></div>
             <div class="admin-financial-card"><div class="admin-financial-label">Giro do mês</div><div class="admin-financial-value">${formatCurrencyBRL(metrics.monthGross)}</div></div>
             <div class="admin-financial-card"><div class="admin-financial-label">Entregues no mês</div><div class="admin-financial-value">${formatCurrencyBRL(metrics.monthDelivered)}</div></div>
             <div class="admin-financial-card"><div class="admin-financial-label">Ticket médio</div><div class="admin-financial-value">${formatCurrencyBRL(metrics.avgTicket)}</div></div>
             <div class="admin-financial-card"><div class="admin-financial-label">Pedidos do mês</div><div class="admin-financial-value">${metrics.monthOrders}</div></div>
             <div class="admin-financial-card"><div class="admin-financial-label">Cancelados no mês</div><div class="admin-financial-value">${metrics.monthCancelledOrders}</div></div>`
        }
      </div>
      <div class="admin-financial-sections">
        <div class="admin-financial-panel">
          <div class="admin-financial-panel-title">Giro por dia ${metrics.hasDateFilter ? '(período)' : '(mês atual)'}</div>
          ${metrics.dailyRows.length ? `
            <div class="admin-financial-list">
              ${metrics.dailyRows.map((row) => `
                <div class="admin-financial-row">
                  <span>${row.label}</span>
                  <strong>${formatCurrencyBRL(row.amount)}</strong>
                </div>
              `).join('')}
            </div>
          ` : '<div class="admin-financial-empty">Sem pedidos no período selecionado.</div>'}
        </div>
        <div class="admin-financial-panel">
          <div class="admin-financial-panel-title">Faturamento por pagamento ${metrics.hasDateFilter ? '(período)' : '(mês atual)'}</div>
          ${metrics.paymentRows.length ? `
            <div class="admin-financial-list">
              ${metrics.paymentRows.map((row) => `
                <div class="admin-financial-row">
                  <span>${escapeHtml(row.label)}</span>
                  <strong>${formatCurrencyBRL(row.amount)}</strong>
                </div>
              `).join('')}
            </div>
          ` : '<div class="admin-financial-empty">Sem dados de pagamento no período selecionado.</div>'}
        </div>
      </div>
    </div>
  `;
}

function getActiveCouriers() {
  return (state.couriers || []).filter((courier) => courier.active !== false);
}

function getCourierOptionsHtml(selectedId = '') {
  const activeRows = getActiveCouriers();
  if (!activeRows.length) {
    return `<option value="">Sem entregadores ativos</option>`;
  }
  const selected = String(selectedId || '').trim();
  return ['<option value="">Selecionar motoboy</option>'].concat(activeRows.map((courier) => {
    const id = String(courier.id || '').trim();
    const selectedAttr = id && selected === id ? 'selected' : '';
    const label = `${courier.name}${courier.vehicle ? ` · ${courier.vehicle}` : ''}`;
    return `<option value="${escapeHtml(id)}" ${selectedAttr}>${escapeHtml(label)}</option>`;
  })).join('');
}

async function assignCourierToOrder(orderKey) {
  const key = String(orderKey || '').trim();
  if (!key) return;
  if (!isCurrentUserAdmin()) {
    showToast('Somente admin pode atribuir motoboy.', 'error');
    return;
  }
  const selectEl = document.getElementById(`courierSelect_${key}`);
  const courierId = String(selectEl && selectEl.value ? selectEl.value : '').trim();
  if (!courierId) {
    showToast('Selecione um motoboy.', 'error');
    return;
  }
  const courier = getCourierById(courierId);
  if (!courier || courier.active === false) {
    showToast('Motoboy invalido/inativo.', 'error');
    return;
  }
  const order = findOrderByKey(key);
  if (!order || !order.dbId) {
    showToast('Pedido nao encontrado.', 'error');
    return;
  }
  const client = initRemoteClient();
  if (!client) {
    showToast('Supabase nao configurado.', 'error');
    return;
  }
  const nowIso = new Date().toISOString();
  const { error } = await client
    .from('orders')
    .update({
      courier_id: courier.id,
      courier_name: courier.name,
      courier_email: courier.email || null,
      assigned_at: nowIso,
      assigned_by: state.authUser?.email || null
    })
    .eq('id', order.dbId);
  if (error) {
    console.error('Falha ao atribuir motoboy:', error);
    showToast('Falha ao atribuir motoboy no banco.', 'error');
    return;
  }
  await refreshOrdersFromStorage();
  adminTab('orders', document.querySelector('.admin-tab.active'));
  showToast(`Motoboy ${courier.name} atribuido ao pedido.`, 'success');
}

async function setOrderInRoute(orderKey) {
  const key = String(orderKey || '').trim();
  const order = findOrderByKey(key);
  if (!order) {
    showToast('Pedido nao encontrado.', 'error');
    return;
  }
  if (!String(order.courierId || '').trim()) {
    showToast('Atribua um motoboy antes de sair para entrega.', 'error');
    return;
  }
  await updateOrderStatus(key, 'in_route');
}

function renderAdminCouriersTab() {
  const body = document.getElementById('adminBody');
  if (!body) return;
  if (!isCurrentUserAdmin()) {
    body.innerHTML = '<div style="text-align:center;padding:32px;color:var(--muted)">Somente admin pode gerir entregadores.</div>';
    return;
  }
  const courierRows = state.couriers || [];
  body.innerHTML = `
    <div style="margin-bottom:12px;font-size:13px;color:var(--muted)">Cadastre e gerencie os motoboys que podem receber entregas.</div>
    <form onsubmit="createCourierFromAdmin(event)" class="admin-product-form" style="background:var(--cream);border:1px solid rgba(0,0,0,0.08);padding:12px;border-radius:12px;margin-bottom:12px;display:grid;gap:8px">
      <div class="admin-grid-2">
        <input id="courierName" placeholder="Nome do motoboy" style="padding:10px;border-radius:10px;border:2px solid rgba(0,0,0,0.08);font-family:inherit" required />
        <input id="courierEmail" type="email" placeholder="E-mail de login" style="padding:10px;border-radius:10px;border:2px solid rgba(0,0,0,0.08);font-family:inherit" required />
      </div>
      <div class="admin-grid-3">
        <input id="courierPhone" placeholder="Telefone" style="padding:10px;border-radius:10px;border:2px solid rgba(0,0,0,0.08);font-family:inherit" />
        <input id="courierVehicle" placeholder="Veiculo (Ex: Moto CG)" style="padding:10px;border-radius:10px;border:2px solid rgba(0,0,0,0.08);font-family:inherit" />
        <input id="courierArea" placeholder="Area de entrega" style="padding:10px;border-radius:10px;border:2px solid rgba(0,0,0,0.08);font-family:inherit" />
      </div>
      <label style="display:flex;gap:8px;align-items:center;padding:10px 0"><input id="courierActive" type="checkbox" checked /> Ativo</label>
      <button type="submit" class="btn-primary" style="padding:12px">Cadastrar motoboy</button>
    </form>
    <div style="display:grid;gap:8px">
      ${courierRows.length ? courierRows.map((courier) => `
        <div class="admin-order-card">
          <div class="admin-order-header"><span class="admin-order-id">${escapeHtml(courier.name)}</span><span class="order-status-badge ${courier.active ? 'status-accepted' : 'status-cancelled'}">${courier.active ? 'Ativo' : 'Inativo'}</span></div>
          <div class="admin-order-info">E-mail: ${escapeHtml(courier.email || 'Nao informado')}</div>
          <div class="admin-order-info">Telefone: ${escapeHtml(courier.phone || '--')} · Veiculo: ${escapeHtml(courier.vehicle || '--')}</div>
          <div class="admin-order-info">Area: ${escapeHtml(courier.area || '--')}</div>
          <div class="admin-order-actions">
            <button type="button" class="btn-secondary" onclick='toggleCourierActive("${escapeHtml(courier.id)}")'>${courier.active ? 'Desativar' : 'Ativar'}</button>
            <button type="button" class="btn-secondary" onclick='deleteCourierFromAdmin("${escapeHtml(courier.id)}")'>Excluir</button>
          </div>
        </div>
      `).join('') : '<div style="text-align:center;padding:20px;color:var(--muted)">Nenhum motoboy cadastrado.</div>'}
    </div>
  `;
}

async function createCourierFromAdmin(event) {
  event.preventDefault();
  if (!isCurrentUserAdmin()) return;
  const name = String(document.getElementById('courierName')?.value || '').trim();
  const email = String(document.getElementById('courierEmail')?.value || '').trim();
  const phone = String(document.getElementById('courierPhone')?.value || '').trim();
  const vehicle = String(document.getElementById('courierVehicle')?.value || '').trim();
  const area = String(document.getElementById('courierArea')?.value || '').trim();
  const active = !!document.getElementById('courierActive')?.checked;

  if (!name || !email) {
    showToast('Informe nome e e-mail do motoboy.', 'error');
    return;
  }

  const courierId = (window.crypto && typeof window.crypto.randomUUID === 'function')
    ? window.crypto.randomUUID()
    : [Date.now(), Math.random().toString(16).slice(2), Math.random().toString(16).slice(2), Math.random().toString(16).slice(2), Math.random().toString(16).slice(2, 14)].join('-');
  const localCourier = { id: courierId, name, email, phone, vehicle, area, active };
  let persistedCourier = localCourier;

  try {
    const savedRemote = await saveCourierRemote(localCourier);
    if (savedRemote && savedRemote.id) {
      persistedCourier = { ...localCourier, id: String(savedRemote.id) };
    }
  } catch (err) {
    console.error('Falha ao salvar motoboy no Supabase:', err);
    showToast('Falha ao salvar motoboy no banco.', 'error');
    return;
  }

  state.couriers.unshift(persistedCourier);
  saveCouriersLocal();

  showToast('Motoboy cadastrado no banco.', 'success');
  event.target.reset();
  const activeInput = document.getElementById('courierActive');
  if (activeInput) activeInput.checked = true;
  renderAdminCouriersTab();
}

async function toggleCourierActive(courierId) {
  const id = String(courierId || '').trim();
  const idx = state.couriers.findIndex((courier) => String(courier.id || '').trim() === id);
  if (idx < 0) return;
  state.couriers[idx].active = !state.couriers[idx].active;
  saveCouriersLocal();
  try {
    await saveCourierRemote(state.couriers[idx]);
  } catch (err) {
    console.error('Falha ao atualizar motoboy no Supabase:', err);
    showToast('Falha ao atualizar no banco.', 'error');
    return;
  }
  renderAdminCouriersTab();
}

async function deleteCourierFromAdmin(courierId) {
  const id = String(courierId || '').trim();
  if (!id) return;
  if (!confirm('Excluir este motoboy?')) return;
  state.couriers = state.couriers.filter((courier) => String(courier.id || '').trim() !== id);
  saveCouriersLocal();
  try {
    await deleteCourierRemote(id);
  } catch (err) {
    console.error('Falha ao remover motoboy no Supabase:', err);
  }
  renderAdminCouriersTab();
}

async function openAdmin(){
  document.getElementById('adminOverlay').style.display='flex';
  await syncCouriersFromRemote();
  await refreshOrdersFromStorage();
  subscribeAllOrdersRealtime();
  adminTab('orders',document.querySelector('.admin-tab'));
}
function closeAdmin(){
  closeProductEditModal();
  Object.keys(state.orderTrackingSubscriptions).forEach((orderKey) => unsubscribeOrderRealtime(orderKey));
  document.getElementById('adminOverlay').style.display='none';
}
function adminTab(tab,btn){
  document.querySelectorAll('.admin-tab').forEach(t=>t.classList.remove('active'));
  if(btn) btn.classList.add('active');
  const body=document.getElementById('adminBody');
  state.orders = (Array.isArray(state.orders) ? state.orders : []).map((order) => normalizeStoredOrder(order));
  if(tab==='orders'){
    if(!state.orders.length){body.innerHTML='<div style="text-align:center;padding:32px;color:var(--muted)">Nenhum pedido ainda</div>';return;}
    const closedSet = readClosedOrdersSet();
    const activeOrders = state.orders.filter((order) => !closedSet.has(getOrderKey(order)));
    body.innerHTML=`
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
        <div style="font-size:13px;color:var(--muted)">Pedidos entregues/cancelados podem ser fechados para limpar a lista.</div>
        <button type="button" class="btn-secondary" style="padding:8px 12px" onclick="showClosedOrdersFromAdmin()">Mostrar fechados</button>
      </div>
      ${activeOrders.length ? activeOrders.map((o)=>`
      <div class="admin-order-card">
        <div class="admin-order-header"><span class="admin-order-id">${o.id}</span><span class="order-date">${o.data}</span></div>
        <div class="admin-order-info">\u{1F464} ${o.nome} · \u{1F4F1} ${o.telefone}</div>
        <div class="admin-order-info">\u{1F4E6} ${o.itens}</div>
        <div class="admin-order-info">\u{1F4CD} ${sanitizeAddressText(o.endereco)}</div>
        <div class="admin-order-info">\u{1F6F5} Motoboy: ${escapeHtml(o.courierName || 'Nao atribuido')}</div>
        <div class="admin-order-info" style="font-weight:700">\u{1F4B0} R$ ${o.total} · ${o.pagamento} · <span class="order-status-badge status-${normalizeOrderStatus(o.status)}">${getOrderStatusLabel(o.status)}</span></div>
        ${['preparing', 'accepted'].includes(normalizeOrderStatus(o.status)) ? `
          <div class="admin-order-info" style="margin-top:6px">
            <select id="courierSelect_${escapeHtml(getOrderKey(o))}" style="width:100%;padding:10px;border-radius:10px;border:2px solid rgba(0,0,0,0.08);font-family:inherit">
              ${getCourierOptionsHtml(o.courierId)}
            </select>
          </div>
        ` : ''}
        <div class="admin-order-actions">
          ${normalizeOrderStatus(o.status) === 'pending' ? `<button type="button" class="btn-primary" onclick='updateOrderStatus("${escapeHtml(getOrderKey(o))}","accepted")'>Aceitar</button>` : ''}
          ${normalizeOrderStatus(o.status) === 'accepted' ? `<button type="button" class="btn-primary" onclick='updateOrderStatus("${escapeHtml(getOrderKey(o))}","preparing")'>Preparando</button>` : ''}
          ${['accepted', 'preparing'].includes(normalizeOrderStatus(o.status)) ? `<button type="button" class="btn-secondary" onclick='assignCourierToOrder("${escapeHtml(getOrderKey(o))}")'>Atribuir motoboy</button>` : ''}
          ${normalizeOrderStatus(o.status) === 'preparing' ? `<button type="button" class="btn-primary" onclick='setOrderInRoute("${escapeHtml(getOrderKey(o))}")'>Saiu para entrega</button>` : ''}
          ${normalizeOrderStatus(o.status) === 'in_route' ? `<button type="button" class="btn-secondary" onclick='openAdminTrackingPage("${escapeHtml(getOrderKey(o))}")'>Abrir rastreamento</button>` : ''}
          ${normalizeOrderStatus(o.status) === 'in_route' ? `<button type="button" class="btn-primary" onclick='updateOrderStatus("${escapeHtml(getOrderKey(o))}","delivered")'>Finalizar entrega</button>` : ''}
          ${normalizeOrderStatus(o.status) !== 'delivered' && normalizeOrderStatus(o.status) !== 'cancelled' ? `<button type="button" class="btn-secondary" onclick='updateOrderStatus("${escapeHtml(getOrderKey(o))}","cancelled")'>Cancelar</button>` : ''}
          ${(normalizeOrderStatus(o.status) === 'delivered' || normalizeOrderStatus(o.status) === 'cancelled') ? `<button type="button" class="btn-secondary" onclick='closeOrderFromAdmin("${escapeHtml(getOrderKey(o))}")'>Fechar</button>` : ''}
        </div>
      </div>`).join('') : '<div style="text-align:center;padding:24px;color:var(--muted)">Nenhum pedido ativo. Clique em "Mostrar fechados" para ver os pedidos encerrados.</div>'}
    `;
  } else if(tab==='financial'){
    renderAdminFinancialTab();
  } else if (tab === 'couriers') {
    renderAdminCouriersTab();
  } else if(tab==='products'){
    if (!isCurrentUserAdmin()) {
      body.innerHTML = '<div style="text-align:center;padding:32px;color:var(--muted)">Somente a conta admin pode cadastrar produtos.</div>';
      return;
    }
    body.innerHTML=`
      <div style="margin-bottom:12px;font-size:13px;color:var(--muted);line-height:1.6">
        Cadastre produtos direto no app. Os dados ficam persistidos no banco para todos.
      </div>
      <form onsubmit="createProductFromAdmin(event)" class="admin-product-form" style="background:var(--cream);border:1px solid rgba(0,0,0,0.08);padding:12px;border-radius:12px;margin-bottom:12px;display:grid;gap:8px">
        <div class="admin-grid-2">
          <input id="adminProdNome" placeholder="Produto (ex: X-Bacon Parada)" style="padding:10px;border-radius:10px;border:2px solid rgba(0,0,0,0.08);font-family:inherit" required />
          <input id="adminProdCategoria" placeholder="Categoria (ex: Hambúrgueres)" style="padding:10px;border-radius:10px;border:2px solid rgba(0,0,0,0.08);font-family:inherit" required />
        </div>
        <div class="admin-grid-2">
          <input id="adminProdDescricao" placeholder="Descrição curta" style="padding:10px;border-radius:10px;border:2px solid rgba(0,0,0,0.08);font-family:inherit" />
          <input id="adminProdImage" placeholder="URL da imagem (opcional)" style="padding:10px;border-radius:10px;border:2px solid rgba(0,0,0,0.08);font-family:inherit" />
        </div>
        <div class="admin-grid-3">
          <input id="adminProdPreco" placeholder="Preço (ex: 27,90)" style="padding:10px;border-radius:10px;border:2px solid rgba(0,0,0,0.08);font-family:inherit" required />
          <input id="adminProdPrecoPromo" placeholder="Preço promocional (opcional)" style="padding:10px;border-radius:10px;border:2px solid rgba(0,0,0,0.08);font-family:inherit" />
          <input id="adminProdEstoque" type="number" min="0" placeholder="Estoque" style="padding:10px;border-radius:10px;border:2px solid rgba(0,0,0,0.08);font-family:inherit" />
        </div>
        <div class="admin-check-row" style="display:flex;gap:8px;align-items:center">
          <label style="display:flex;gap:8px;align-items:center"><input id="adminProdDisponivel" type="checkbox"/> Disponível</label>
          <label style="display:flex;gap:8px;align-items:center"><input id="adminProdDestaque" type="checkbox"/> Destaque</label>
          <label style="display:flex;gap:8px;align-items:center"><input id="adminProdPromocao" type="checkbox"/> Promoção</label>
        </div>
        <div>
          <label style="font-size:13px;color:var(--muted)">Adicionais / Extras (formato: Nome:preco, separados por vírgula)</label>
          <input id="adminProdExtras" placeholder="Queijo:3,Bacon:4" style="width:100%;padding:10px;border-radius:10px;border:2px solid rgba(0,0,0,0.08);margin-top:6px" />
        </div>
        <button type="submit" class="btn-primary" style="padding:12px">Salvar produto</button>
      </form>
      <div style="display:grid;gap:8px">${state.products.map(p=>`<div class="admin-product-card"><div style="display:flex;gap:12px;align-items:center"><div style="width:60px;height:48px;border-radius:8px;overflow:hidden;background:#f6f2ea;display:flex;align-items:center;justify-content:center">${p.image?`<img src="${escapeHtml(p.image)}" style="width:100%;height:100%;object-fit:cover"/>`:p.emoji}</div><div class="admin-product-info" style="flex:1"><div class="admin-product-name">${escapeHtml(p.nome)}</div><div style="font-size:13px;color:var(--muted)"> ${escapeHtml(p.categoria)} · Estoque: ${p.estoque} ${p.ativo? '': ' · Indisponível'}</div></div><div style="display:flex;flex-direction:column;gap:6px"><div style="font-weight:800;color:var(--amber-dark)">R$ ${Number(p.preco).toFixed(2).replace('.',',')}</div>${p.precoPromo?`<div style="font-size:13px;color:#C2410C">Promo: R$ ${Number(p.precoPromo).toFixed(2).replace('.',',')}</div>`:''}</div></div><div style="display:flex;gap:8px;margin-top:8px"><button type="button" class="admin-product-edit-btn" onclick='openProductEditModal(${JSON.stringify(String(p.id))})'>Editar</button><button type="button" class="btn-secondary" onclick='deleteProductFromAdmin(${JSON.stringify(String(p.id))})'>Excluir</button></div></div>`).join('')}</div>`;
  } else {
    body.innerHTML=`<div style="margin-bottom:12px;font-size:13px;color:var(--muted)">Categorias geradas pelos produtos cadastrados no app.</div>${state.categories.map(c=>`<div style="display:flex;align-items:center;gap:10px;padding:10px;background:var(--cream);border-radius:10px;margin-bottom:8px"><span style="font-size:28px">${c.emoji}</span><span style="font-weight:700">${c.nome}</span></div>`).join('')}`;
  }
}
async function createProductFromAdmin(event){
  event.preventDefault();
  if (!isCurrentUserAdmin()) {
    showToast('Apenas admin pode cadastrar produto.', 'error');
    return;
  }
  const nome = document.getElementById('adminProdNome')?.value.trim() || '';
  const categoria = document.getElementById('adminProdCategoria')?.value.trim() || '';
  const descricao = document.getElementById('adminProdDescricao')?.value.trim() || '';
  const image = document.getElementById('adminProdImage')?.value.trim() || '';
  const precoRaw = document.getElementById('adminProdPreco')?.value.trim() || '';
  const precoPromoRaw = document.getElementById('adminProdPrecoPromo')?.value.trim() || '';
  const estoqueRaw = document.getElementById('adminProdEstoque')?.value.trim() || '';
  const disponivel = !!document.getElementById('adminProdDisponivel')?.checked;
  const destaque = !!document.getElementById('adminProdDestaque')?.checked;
  const promocao = !!document.getElementById('adminProdPromocao')?.checked;
  const extrasRaw = document.getElementById('adminProdExtras')?.value.trim() || '';
  if(!categoria || !nome || !precoRaw){ showToast('Preencha nome, categoria e preco.','error'); return; }

  const preco = parsePrice(precoRaw);
  const precoPromo = precoPromoRaw ? parsePrice(precoPromoRaw) : null;
  if(!Number.isFinite(preco) || preco <= 0){ showToast('Preco invalido.','error'); return; }

  const estoque = estoqueRaw ? Math.max(0, parseInt(estoqueRaw, 10) || 0) : 99;

  // parse extras like "Queijo:3,Bacon:4"
  const extras = [];
  if (extrasRaw) {
    extrasRaw.split(',').forEach(part => {
      const [label, price] = part.split(':').map(s => String(s||'').trim());
      if (label) extras.push({ id: `${label.toLowerCase().replace(/\s+/g,'_')}_${Math.random().toString(36).slice(2,6)}`, label, price: parsePrice(price || '0') });
    });
  }

  const newProduct = {
    id: null,
    nome,
    categoria,
    descricao,
    image: image || '',
    preco: Number(preco.toFixed(2)),
    precoPromo: precoPromo ? Number(precoPromo.toFixed(2)) : null,
    emoji: safeIcon('', getCategoryIcon(categoria)),
    estoque,
    ativo: !!disponivel,
    destaque: !!destaque,
    promocao: !!promocao,
    extras: extras
  };

  try {
    await upsertProductRemote(newProduct);
  } catch (err) {
    console.error('Falha ao salvar produto no Supabase:', err);
    showToast('Falha ao salvar produto no banco.', 'error');
    return;
  }
  await loadData();
  renderCategories();
  renderProducts();
  showToast('Produto salvo no banco!', 'success');

  const form = event.target;
  if(form && form.reset) form.reset();
  adminTab('products', getAdminTabButton('products'));
}

function getAdminTabButton(tabName) {
  return Array.from(document.querySelectorAll('.admin-tab')).find((tab) => {
    const attr = String(tab.getAttribute('onclick') || '');
    return attr.includes(`'${tabName}'`);
  }) || null;
}
async function deleteProductFromAdmin(productId){
  if(!isCurrentUserAdmin()){ showToast('Apenas admin pode excluir produto.','error'); return; }
  const id = String(productId||'').trim();
  if(!id) return;
  if(!confirm('Excluir produto? Esta ação não pode ser desfeita.')) return;
  try {
    await deleteProductRemote(id);
  } catch (err) {
    console.error('Falha ao excluir produto no Supabase:', err);
    showToast('Falha ao excluir no banco.', 'error');
    return;
  }
  await loadData();
  renderCategories(); renderProducts(); adminTab('products', getAdminTabButton('products'));
  showToast('Produto excluído.','success');
}
function openProductEditModal(productId){
  if (!isCurrentUserAdmin()) {
    showToast('Apenas admin pode editar produto.', 'error');
    return;
  }

  const idx = state.products.findIndex((p) => String(p.id) === String(productId));
  if (idx < 0) {
    showToast('Produto nao encontrado.', 'error');
    return;
  }

  const current = state.products[idx];
  state.editingProductId = String(current.id);

  document.getElementById('editProdNome').value = current.nome || '';
  document.getElementById('editProdDescricao').value = current.descricao || '';
  document.getElementById('editProdCategoria').value = current.categoria || '';
  document.getElementById('editProdSub').value = current.subcategoria || '';
  document.getElementById('editProdPreco').value = String(Number(current.preco || 0).toFixed(2)).replace('.', ',');
  document.getElementById('editProdPrecoPromo').value = current.precoPromo ? String(Number(current.precoPromo).toFixed(2)).replace('.',',') : '';
  document.getElementById('editProdImage').value = current.image || '';
  const emojiInput = document.getElementById('editProdEmoji');
  if (emojiInput) emojiInput.value = current.emoji || '';
  document.getElementById('editProdEstoque').value = String(current.estoque ?? 99);
  document.getElementById('editProdDisponivel').checked = current.ativo!==false;
  document.getElementById('editProdDestaque').checked = !!current.destaque;
  document.getElementById('editProdPromocao').checked = !!current.promocao;
  document.getElementById('editProdAdicionais').value = Array.isArray(current.extras)? current.extras.map(e=>`${e.label}:${e.price}`).join(',') : '';
  document.getElementById('editProdOrder').value = current.order || '';

  const overlay = document.getElementById('adminProductEditOverlay');
  if (overlay) overlay.style.display = 'flex';
}

function closeProductEditModal(){
  const overlay = document.getElementById('adminProductEditOverlay');
  if (overlay) overlay.style.display = 'none';
  state.editingProductId = null;
}

async function submitProductEditFromAdmin(event){
  event.preventDefault();
  if (!isCurrentUserAdmin()) {
    showToast('Apenas admin pode editar produto.', 'error');
    return;
  }

  const productId = String(state.editingProductId || '').trim();
  if (!productId) {
    showToast('Produto invalido para edicao.', 'error');
    return;
  }

  const idx = state.products.findIndex((p) => String(p.id) === productId);
  if (idx < 0) {
    showToast('Produto nao encontrado.', 'error');
    return;
  }

  const current = state.products[idx];
  const categoria = (document.getElementById('editProdCategoria')?.value || '').trim();
  const nome = (document.getElementById('editProdNome')?.value || '').trim();
  const precoRaw = (document.getElementById('editProdPreco')?.value || '').trim();
  const emojiRaw = (document.getElementById('editProdEmoji')?.value || '').trim();
  const estoqueRaw = (document.getElementById('editProdEstoque')?.value || '').trim();

  if (!categoria || !nome || !precoRaw) {
    showToast('Preencha categoria, produto e preco.', 'error');
    return;
  }

  const preco = parsePrice(precoRaw);
  if (!Number.isFinite(preco) || preco <= 0) {
    showToast('Preco invalido.', 'error');
    return;
  }

  const updated = {
    ...current,
    nome,
    descricao: (document.getElementById('editProdDescricao')?.value || '').trim(),
    categoria,
    subcategoria: (document.getElementById('editProdSub')?.value || '').trim(),
    preco: Number(preco.toFixed(2)),
    precoPromo: (document.getElementById('editProdPrecoPromo')?.value ? Number(parsePrice(document.getElementById('editProdPrecoPromo').value).toFixed(2)) : null),
    image: (document.getElementById('editProdImage')?.value || '').trim(),
    emoji: safeIcon(emojiRaw, getCategoryIcon(categoria)),
    estoque: Math.max(0, parseInt(estoqueRaw, 10) || 0),
    ativo: !!document.getElementById('editProdDisponivel')?.checked,
    destaque: !!document.getElementById('editProdDestaque')?.checked,
    promocao: !!document.getElementById('editProdPromocao')?.checked,
    extras: (function(){
      const raw = (document.getElementById('editProdAdicionais')?.value || '').trim();
      const out = [];
      if(raw){ raw.split(',').forEach(part=>{ const [label, price] = part.split(':').map(s=>String(s||'').trim()); if(label) out.push({ id: `${label.toLowerCase().replace(/\s+/g,'_')}_${Math.random().toString(36).slice(2,6)}`, label, price: parsePrice(price||'0') }); }); }
      return out;
    })(),
    order: (document.getElementById('editProdOrder')?.value || '').trim()
  };

  try {
    await upsertProductRemote(updated);
  } catch (err) {
    console.error('Falha ao atualizar produto no Supabase:', err);
    showToast('Falha ao atualizar no banco.', 'error');
    return;
  }
  await loadData();
  renderCategories();
  renderProducts();
  showToast('Produto atualizado no banco!','success');
  closeProductEditModal();

  adminTab('products', getAdminTabButton('products'));
}
function closeOrderFromAdmin(orderKey) {
  const key = String(orderKey || '').trim();
  if (!key) return;
  const closedSet = readClosedOrdersSet();
  closedSet.add(key);
  writeClosedOrdersSet(closedSet);
  adminTab('orders', document.querySelector('.admin-tab.active'));
  showToast('Pedido fechado na lista do admin.','success');
}

function showClosedOrdersFromAdmin() {
  const body = document.getElementById('adminBody');
  const closedSet = readClosedOrdersSet();
  const closedOrders = state.orders.filter((order) => closedSet.has(getOrderKey(order)));
  if (!closedOrders.length) {
    body.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
        <div style="font-size:13px;color:var(--muted)">Nenhum pedido fechado.</div>
        <button type="button" class="btn-secondary" style="padding:8px 12px" onclick="adminTab('orders', document.querySelector('.admin-tab.active'))">Voltar</button>
      </div>`;
    return;
  }

  body.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
      <div style="font-size:13px;color:var(--muted)">Pedidos fechados no painel admin.</div>
      <button type="button" class="btn-secondary" style="padding:8px 12px" onclick="adminTab('orders', document.querySelector('.admin-tab.active'))">Voltar</button>
    </div>
    ${closedOrders.map((o) => `
      <div class="admin-order-card">
        <div class="admin-order-header"><span class="admin-order-id">${o.id}</span><span class="order-date">${o.data}</span></div>
        <div class="admin-order-info">\u{1F464} ${o.nome} · \u{1F4F1} ${o.telefone}</div>
        <div class="admin-order-info">\u{1F4E6} ${o.itens}</div>
        <div class="admin-order-info">\u{1F4CD} ${sanitizeAddressText(o.endereco)}</div>
        <div class="admin-order-info" style="font-weight:700">\u{1F4B0} R$ ${o.total} · ${o.pagamento}</div>
        <div style="display:flex;justify-content:flex-end">
          <button type="button" class="btn-secondary" style="padding:10px 12px" onclick='reopenOrderFromAdmin("${escapeHtml(getOrderKey(o))}")'>Reabrir</button>
        </div>
      </div>
    `).join('')}
  `;
}

function reopenOrderFromAdmin(orderKey) {
  const key = String(orderKey || '').trim();
  if (!key) return;
  const closedSet = readClosedOrdersSet();
  closedSet.delete(key);
  writeClosedOrdersSet(closedSet);
  showClosedOrdersFromAdmin();
  showToast('Pedido reaberto na lista do admin.','success');
}

async function updateOrderStatus(orderKey, status, options = {}){
  const key = String(orderKey || '').trim();
  const idx = state.orders.findIndex((order) => getOrderKey(order) === key);
  if (idx < 0) return;
  const normalizedStatus = normalizeOrderStatus(status);
  const currentOrder = state.orders[idx];
  const isAdmin = isCurrentUserAdmin();
  const isCourier = isCurrentUserCourier();
  if (!isAdmin && !isCourier) {
    if (!options.silent) showToast('Sem permissao para alterar status.', 'error');
    return;
  }
  if (isCourier && !isAdmin) {
    const courierId = String(state.authUser?.courierId || '').trim();
    const assignedCourier = String(currentOrder.courierId || '').trim();
    const canControl = (courierId && assignedCourier && courierId === assignedCourier) || (normalizeText(state.authUser?.email || '') && normalizeText(state.authUser?.email || '') === normalizeText(currentOrder.courierEmail || ''));
    const allowedStatuses = ['in_route', 'delivered'];
    if (!canControl || !allowedStatuses.includes(normalizedStatus)) {
      if (!options.silent) showToast('Motoboy pode alterar apenas entregas atribuidas.', 'error');
      return;
    }
  }
  const nowIso = new Date().toISOString();
  const client = initRemoteClient();
  if (!client || !currentOrder.dbId) {
    showToast('Pedido sem vínculo com banco.', 'error');
    return;
  }

  const patch = {
    status: normalizedStatus
  };
  if (normalizedStatus === 'accepted') patch.accepted_at = nowIso;
  if (normalizedStatus === 'preparing') patch.preparing_at = nowIso;
  if (normalizedStatus === 'in_route') {
    patch.in_route_at = nowIso;
    if (!currentOrder.courierId && isCurrentUserCourier()) {
      patch.courier_id = String(state.authUser?.courierId || '').trim() || null;
      patch.courier_name = state.authUser?.displayName || null;
      patch.courier_email = state.authUser?.email || null;
      patch.assigned_at = currentOrder.assignedAt || nowIso;
      patch.assigned_by = currentOrder.assignedBy || state.authUser?.email || null;
    }
  }
  if (normalizedStatus === 'delivered') {
    patch.delivered_at = nowIso;
    patch.delivered_by = state.authUser?.email || null;
  }

  const { error } = await client.from('orders').update(patch).eq('id', currentOrder.dbId);
  if (error) {
    console.error('Falha ao atualizar status no banco:', error);
    if (!options.silent) showToast('Falha ao atualizar status no banco.', 'error');
    return;
  }

  if (normalizedStatus === 'in_route') {
    await ensureOrderTrackingRow(currentOrder);
  }
  if (normalizedStatus === 'delivered' || normalizedStatus === 'cancelled') {
    try {
      await client
        .from('order_tracking')
        .upsert({
          order_id: currentOrder.dbId,
          active: false,
          updated_at: nowIso,
          courier_id: currentOrder.courierId || null
        }, { onConflict: 'order_id' });
    } catch (_err) {}
    if (state.adminTrackingWatchId != null) {
      navigator.geolocation.clearWatch(state.adminTrackingWatchId);
      state.adminTrackingWatchId = null;
    }
  }

  await refreshOrdersFromStorage();

  if (!options.silent) showToast(`Status: ${getOrderStatusLabel(normalizedStatus)}`,'success');

  if (normalizedStatus === 'delivered' || normalizedStatus === 'cancelled') {
    const closedSet = readClosedOrdersSet();
    closedSet.add(key);
    writeClosedOrdersSet(closedSet);
  }

  adminTab('orders', document.querySelector('.admin-tab.active'));
  renderCourierOrdersPage();
  if (normalizedStatus === 'in_route' && !options.fromTrackingPage) {
    showToast('Pedido em rota. Abra o rastreamento para enviar localizacao.', 'success');
  }
}
function showToast(msg,type=''){const t=document.getElementById('toast');t.textContent=msg;t.className=`toast ${type} show`;setTimeout(()=>t.classList.remove('show'),2800);}



























