(function () {
    const cache = new Map();
    const pendingReads = new Map();
    let posSessionsCache = [];
    let activeSessionCache = null;
    let refreshAllPromise = null;
    let refreshAllKeySignature = "";
    let refreshAllCompletedAt = 0;
    const refreshAllTtlMs = 15000;
    const persistentCacheTtlMs = 5 * 60 * 1000;

    function request(url, options = {}) {
        const shareRead = Object.keys(options).length === 0;
        if (!shareRead) return sendRequest(url, options);
        if (pendingReads.has(url)) return pendingReads.get(url);
        const pending = sendRequest(url, options).finally(() => pendingReads.delete(url));
        pendingReads.set(url, pending);
        return pending;
    }

    async function sendRequest(url, options = {}) {
        const method = String(options.method || "GET").toUpperCase();
        const shouldTimeout = method === "GET";
        const triggerButton = method !== "GET" ? document.activeElement?.closest?.("button") : null;
        const triggerWasDisabled = Boolean(triggerButton?.disabled);
        if (triggerButton) {
            triggerButton.disabled = true;
            triggerButton.classList.add("is-request-pending");
            triggerButton.setAttribute("aria-busy", "true");
        }
        const controller = shouldTimeout ? new AbortController() : null;
        const timeout = controller ? window.setTimeout(() => controller.abort(), 10000) : null;

        let response;
        try {
            response = await fetch(url, {
                headers: {
                    "Content-Type": "application/json",
                    ...(options.headers || {})
                },
                signal: controller?.signal,
                ...options
            });
        } catch (error) {
            if (error?.name === "AbortError") {
                throw new Error("La consulta tardo demasiado. Mostrando datos disponibles.");
            }
            throw error;
        } finally {
            if (timeout) window.clearTimeout(timeout);
            if (triggerButton) {
                triggerButton.disabled = triggerWasDisabled;
                triggerButton.classList.remove("is-request-pending");
                triggerButton.removeAttribute("aria-busy");
            }
        }

        if (!response.ok) {
            const text = await response.text();
            let message = text || `Error ${response.status}`;
            try {
                const payload = JSON.parse(text);
                message = payload.message || payload.title || message;
            } catch { }
            if (response.status === 403 && method !== "GET" && document.body?.dataset?.testAccount === "true") {
                window.BakeSmartQa?.showAction?.(message);
            }
            throw Object.assign(new Error(message), { status: response.status });
        }

        if (response.status === 204) return null;
        const payload = await response.json();
        if (payload?.temporary && payload?.message) {
            window.app?.toast?.warning?.(payload.message, { duration: 12000, title: "Dato temporal de prueba" });
        }
        return payload;
    }

    function persistentKey(key) {
        return `bakesmart.store.${key}`;
    }

    function readPersistent(key) {
        try {
            const raw = localStorage.getItem(persistentKey(key)) || sessionStorage.getItem(persistentKey(key));
            if (!raw) return null;
            const entry = JSON.parse(raw);
            if (!entry || Date.now() - Number(entry.time || 0) > persistentCacheTtlMs) return null;
            return entry.data;
        } catch {
            return null;
        }
    }

    function writePersistent(key, data) {
        try {
            const payload = JSON.stringify({ time: Date.now(), data });
            localStorage.setItem(persistentKey(key), payload);
            sessionStorage.setItem(persistentKey(key), payload);
        } catch { }
    }

    function publish(key, data) {
        cache.set(key, data);
        writePersistent(key, data);
        window.dispatchEvent(new CustomEvent("bakesmart:data-ready", { detail: { key } }));
        return data;
    }

    async function load(key, url, fallback = [], options = {}) {
        const force = Boolean(options.force);
        const cachedData = cache.has(key) ? cache.get(key) : readPersistent(key);

        if (!force && cachedData != null) {
            cache.set(key, cachedData);
            request(url)
                .then(data => publish(key, data))
                .catch(() => { });
            return cachedData;
        }

        try {
            const data = await request(url);
            return publish(key, data);
        } catch (error) {
            if (cachedData != null) return publish(key, cachedData);
            return publish(key, fallback);
        }
    }

    function cached(key, fallback = []) {
        if (cache.has(key)) return cache.get(key);
        const persisted = readPersistent(key);
        if (persisted != null) {
            cache.set(key, persisted);
            return persisted;
        }
        return fallback;
    }

    function isOpenSession(session) {
        const status = normalizeStatus(session?.status);
        return status.startsWith("abiert") || status === "open" || status === "activo" || status === "activa";
    }

    function setPosSessions(data) {
        posSessionsCache = Array.isArray(data) ? data : [];
        activeSessionCache =
            posSessionsCache.find(s => isOpenSession(s) && !s.closedAt) ||
            posSessionsCache.find(isOpenSession) ||
            null;
        return posSessionsCache;
    }

    async function loadPosSessions(options = {}) {
        const force = Boolean(options.force);
        const cachedSessions = readPersistent("posSessions");
        if (!force && cachedSessions) {
            setPosSessions(cachedSessions);
            request("/api/pos/sessions")
                .then(data => {
                    publish("posSessions", data);
                    setPosSessions(data);
                })
                .catch(() => { });
            return posSessionsCache;
        }

        try {
            const sessions = await request("/api/pos/sessions");
            publish("posSessions", sessions);
            setPosSessions(sessions);
        } catch {
            if (cachedSessions) {
                setPosSessions(cachedSessions);
            } else {
                setPosSessions([]);
            }
        }
        return posSessionsCache;
    }

    function normalizeStatus(value) {
        return String(value || "")
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .trim()
            .toLowerCase();
    }

    function activePosSession() {
        return activeSessionCache;
    }

    const loaders = {
        orders: options => load("orders", "/api/orders", [], options),
        inventory: options => load("inventory", "/api/inventory", [], options),
        inventoryMovements: options => load("inventoryMovements", "/api/inventory/movements", [], options),
        customers: options => load("customers", "/api/customers", [], options),
        promotions: options => load("promotions", "/api/promotions", [], options),
        combos: options => load("combos", "/api/combos", [], options),
        users: options => load("users", "/api/users", [], options),
        roles: options => load("roles", "/api/roles", [], options),
        posConfig: options => load("posConfig", "/api/pos/config", {}, options),
        accounting: options => load("accounting", "/api/accounting", {}, options),
        logs: options => load("logs", "/api/logs", [], options)
    };

    function refreshKeysForCurrentPage() {
        const page = String(document.body?.dataset?.page || location.pathname || "").toLowerCase();
        const keys = new Set(["orders", "inventory", "posConfig"]);

        if (page.startsWith("/pos")) ["customers", "promotions", "combos"].forEach(key => keys.add(key));
        if (page.startsWith("/client")) keys.add("customers");
        if (page.startsWith("/orders")) keys.add("customers");
        if (page.startsWith("/marketing")) ["customers", "promotions"].forEach(key => keys.add(key));
        if (page.startsWith("/inventory")) keys.add("inventoryMovements");
        if (page.startsWith("/users")) ["users", "roles"].forEach(key => keys.add(key));
        if (page.startsWith("/roles")) keys.add("roles");
        if (page.startsWith("/accounting")) keys.add("accounting");
        if (page.startsWith("/audit")) keys.add("logs");
        // Los reportes consultan sus propios endpoints autorizados. Precargar usuarios,
        // contabilidad o clientes provoca 403 secundarios para el rol Supervisor.
        if (page.startsWith("/admin")) ["customers", "promotions", "combos", "users", "roles", "accounting"].forEach(key => keys.add(key));

        return [...keys];
    }

    function refreshAll(options = {}) {
        const force = options === true || Boolean(options.force);
        const now = Date.now();
        const keys = Array.isArray(options.keys) ? options.keys : refreshKeysForCurrentPage();
        const keySignature = keys.slice().sort().join("|");
        if (!force && refreshAllPromise && refreshAllKeySignature === keySignature) return refreshAllPromise;
        if (!force && keys.every(key => cache.has(key)) && now - refreshAllCompletedAt < refreshAllTtlMs) {
            return Promise.resolve([]);
        }

        const missingOrForcedKeys = force ? keys : keys.filter(key => !cache.has(key) || now - refreshAllCompletedAt >= refreshAllTtlMs);
        refreshAllKeySignature = keySignature;
        refreshAllPromise = Promise.allSettled(missingOrForcedKeys.map(key => {
            const loader = loaders[key];
            return loader ? loader({ force }) : null;
        }).filter(Boolean)).finally(() => {
            refreshAllCompletedAt = Date.now();
            refreshAllPromise = null;
            refreshAllKeySignature = "";
        });

        return refreshAllPromise;
    }

    function exportCsv(fileName, rows) {
        const headers = Object.keys(rows[0] || {});
        const csv = [
            headers.join(","),
            ...rows.map(row => headers.map(header => `"${String(row[header] ?? "").replaceAll('"', '""')}"`).join(","))
        ].join("\n");
        const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = fileName;
        link.click();
        URL.revokeObjectURL(url);
    }

    const productImageFor = product => {
        const direct = product?.imageUrl || product?.image || product?.photo || product?.imagePath || product?.ImageUrl;
        if (direct) return direct;

        const text = `${product?.code || product?.sku || ""} ${product?.description || product?.item || ""} ${product?.category || ""}`.toLowerCase();
        if (text.includes("gal") || text.includes("galleta")) return "/img/products/galletas-decoradas.jpg";
        if (text.includes("cup") || text.includes("cupcake")) return "/img/products/cupcakes-decorados.jpg";
        if (text.includes("red") || text.includes("velvet")) return "/img/products/cake-red-velvet.jpg";
        if (text.includes("cheese") || text.includes("frutos")) return "/img/products/cheesecake-frutos-rojos.jpg";
        if (text.includes("brown")) return "/img/products/brownie-gourmet.jpg";
        if (text.includes("past") || text.includes("queque") || text.includes("cake")) return "/img/products/pastel-decorado.jpg";
        return "/img/products/producto-sin-imagen.svg";
    };

        const api = {
        refresh: refreshAll,
        refreshClient() {
            return Promise.allSettled([
                load("orders", "/api/orders", [], { force: true }),
                load("inventory", "/api/inventory/catalog", [], { force: true }),
                load("posConfig", "/api/pos/config", {})
            ]);
        },
        async refreshPos() {
            await loadPosSessions({ force: true });
            window.dispatchEvent(new CustomEvent("bakesmart:data-ready", { detail: { key: "posSessions" } }));
        },

        async createOrder(input, signal) {
            return request("/api/orders", { method: "POST", body: JSON.stringify(input), signal });
        },

        async loadDefaultAddress() {
            return request("/api/addresses/default");
        },

        async loadAddresses() {
            return request("/api/addresses");
        },

        async loadProfile() {
            return request("/api/profile/current");
        },

        async saveSetting(key, value) {
            const all = {};
            all[key] = value;
            return request("/api/settings", { method: "POST", body: JSON.stringify(all) });
        },

        async saveAllSettings(settings) {
            return request("/api/settings", { method: "POST", body: JSON.stringify(settings) });
        },

        async loadSettings() {
            return request("/api/settings");
        },

        async loadCatalogOptions() {
            return request("/api/catalog/options");
        },

        async uploadSiteImage(file) {
            const formData = new FormData();
            formData.append("file", file);
            const response = await fetch("/api/assets/site-images", {
                method: "POST",
                body: formData
            });

            if (!response.ok) {
                const text = await response.text();
                let message = text || `Error ${response.status}`;
                try {
                    const payload = JSON.parse(text);
                    message = payload.message || payload.title || message;
                } catch { }
                throw new Error(message);
            }

            return response.json();
        },

        orders: {
            list() {
                const trackingSteps = ["Pendiente pago", "Confirmado", "En produccion", "Listo", "En camino", "Entregado"];
                const stepFor = status => {
                    const normalized = String(status || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toLowerCase();
                    if (normalized.includes("entregad") || normalized.includes("finaliz")) return trackingSteps.length - 1;
                    const index = trackingSteps.findIndex(step => step.toLowerCase() === normalized);
                    return index >= 0 ? index : 0;
        };

                const orderItems = order => {
                    if (Array.isArray(order.items) && order.items.length) return order.items;
                    const parts = String(order.producto || "Pedido").split(",").map(value => value.trim()).filter(Boolean);
                    return parts.map((part, index) => {
                        const match = /^(\d+(?:[.,]\d+)?)\s*x\s*(.+)$/i.exec(part);
                        return {
                            productId: index === 0 ? Number(order.productId || 0) : 0,
                            name: match ? match[2].trim() : part,
                            quantity: match ? Number(match[1].replace(",", ".")) : (index === 0 ? Number(order.quantity || 1) : 1),
                            unitPrice: index === 0 ? Number(order.unitPrice || 0) : 0
                        };
                    });
                };

                return cached("orders").map(order => ({
                    ...order,
                    customerName: order.customerName || order.cliente,
                    status: order.status || order.estado,
                    channel: order.channel || order.canal,
                    deliveryDate: order.deliveryDate || order.entrega,
                    createdAt: order.createdAt || order.entrega || new Date().toISOString(),
                    address: order.address || "",
                    productId: Number(order.productId || 0),
                    quantity: Number(order.quantity || 1),
                    unitPrice: Number(order.unitPrice || 0),
                    items: orderItems(order),
                    tracking: order.tracking || {
                        destinationLat: Number(order.destinationLat || order.destinationLatitude || 0),
                        destinationLng: Number(order.destinationLng || order.destinationLongitude || 0),
                        currentStep: stepFor(order.status || order.estado),
                        steps: trackingSteps
                    }
                }));
            },
            byClient(email) {
                const value = String(email || "").toLowerCase();
                return api.orders.list().filter(order => String(order.customerEmail || order.email || "").toLowerCase() === value || !value);
            },
            async updateStatus(id, status) {
                await request(`/api/orders/${id}/status`, { method: "POST", body: JSON.stringify({ status }) });
                return load("orders", "/api/orders", [], { force: true });
            },
            async markPaid(id, method = "Efectivo") {
                await request(`/api/orders/${id}/pay`, { method: "POST", body: JSON.stringify({ method }) });
                return load("orders", "/api/orders", [], { force: true });
            },
            async delete(id) {
                await request(`/api/orders/${id}`, { method: "DELETE" });
                return load("orders", "/api/orders", [], { force: true });
            },
            create() {
                throw new Error("Crear pedidos debe hacerse desde el formulario del sistema.");
            },
            simulateTracking() {
                return null;
            }
        },
        inventory: {
            list() {
                return cached("inventory").map(product => ({
                    ...product,
                    code: product.code || product.sku,
                    description: product.description || product.item,
                    unit: product.unit || product.unidad,
                    minStock: product.minStock ?? product.min,
                    productType: product.productType || product.type || "",
                    imageUrl: productImageFor(product)
                }));
            },
            sellable() {
                return api.inventory.list()
                    .filter(product => product.active && Number(product.stock) > 0)
                    .filter(product => String(product.productType || product.type || "").toLowerCase() === "producto terminado");
            },
            history() { return cached("inventoryMovements"); },
            add() { throw new Error("Crear productos debe hacerse desde el formulario del sistema."); },
            update() { throw new Error("Editar productos debe hacerse desde el formulario del sistema."); },
            move() { throw new Error("Registrar movimientos debe hacerse desde el formulario del sistema."); },
            toggle() { throw new Error("Cambiar estado debe hacerse desde el formulario del sistema."); }
        },
        customers: {
            list() { return cached("customers"); },
            matchForPos(nameValue, emailValue) {
                const name = String(nameValue || "").trim().toLowerCase();
                const email = String(emailValue || "").trim().toLowerCase();
                if (!name && !email) return null;
                return this.list().find(customer => {
                    const matchesName = !name || String(customer.fullName || customer.name || "").trim().toLowerCase() === name;
                    const matchesEmail = !email || String(customer.email || "").trim().toLowerCase() === email;
                    return matchesName && matchesEmail;
                }) || null;
            },
            search(query) {
                const q = String(query || "").toLowerCase();
                return cached("customers").filter(customer =>
                    !q ||
                    String(customer.fullName || "").toLowerCase().includes(q) ||
                    String(customer.email || "").toLowerCase().includes(q) ||
                    String(customer.phone || "").includes(q)
                );
            },
            async addFrequent(id) {
                const result = await request(`/api/customers/${id}/frequent`, { method: "POST", body: JSON.stringify({}) });
                const rows = cached("customers");
                const customer = rows.find(item => Number(item.id) === Number(id));
                if (customer) customer.frequent = Boolean(result.frequent);
                publish("customers", rows);
                return result;
            }
        },
        marketing: {
            promotions() { return cached("promotions"); },
            posPromotions(customer) {
                const parts = new Intl.DateTimeFormat("en-US", {
                    timeZone: "America/Costa_Rica", year: "numeric", month: "2-digit", day: "2-digit"
                }).formatToParts(new Date());
                const datePart = name => parts.find(part => part.type === name)?.value || "";
                const today = `${datePart("year")}-${datePart("month")}-${datePart("day")}`;
                const normalizeName = value => String(value || "")
                    .normalize("NFD")
                    .replace(/[\u0300-\u036f]/g, "")
                    .trim()
                    .toLowerCase();
                const unique = new Map();
                this.promotions().forEach(promotion => {
                    const key = Number(promotion.id) > 0 ? `id:${Number(promotion.id)}` : `name:${normalizeName(promotion.name)}`;
                    if (!unique.has(key)) unique.set(key, promotion);
                });
                return [...unique.values()]
                    .filter(promotion => promotion.active
                        && (!promotion.startDate || promotion.startDate <= today)
                        && (!promotion.endDate || promotion.endDate >= today)
                        && !normalizeName(promotion.name).includes("cliente frecuente"))
                    .map(promotion => ({
                        ...promotion,
                        eligible: !(promotion.customerIds || []).length
                            || Boolean(customer && promotion.customerIds.map(Number).includes(Number(customer.id)))
                    }));
            },
            suggestedPosPromotion(customer, promotions) {
                if (!customer) return "";
                const assigned = promotions
                    .filter(promotion => promotion.eligible && (promotion.customerIds || []).length)
                    .sort((left, right) => Number(right.discount || 0) - Number(left.discount || 0));
                return assigned.length ? String(assigned[0].id) : customer.frequent ? "frequent" : "";
            },
            async addPromotion(input = {}) {
                const result = await request("/api/promotions", {
                    method: "POST",
                    body: JSON.stringify({
                        id: input.id ? Number(input.id) : null,
                        name: input.name || "",
                        startDate: input.startDate,
                        endDate: input.endDate,
                        discount: Number(input.discount || 0) / 100,
                        isActive: input.isActive !== false,
                        productIds: input.productIds || [],
                        customerIds: input.customerIds || []
                    })
                });
                await load("promotions", "/api/promotions", [], { force: true });
                return result;
            },
            async togglePromotion(id) {
                await request(`/api/promotions/${id}/toggle`, { method: "POST", body: JSON.stringify({}) });
                return load("promotions", "/api/promotions", [], { force: true });
            },
            async sendCampaign(input = {}) {
                return request("/api/marketing/campaigns", {
                    method: "POST",
                    body: JSON.stringify({
                        subject: input.subject || "",
                        message: input.message || "",
                        customerIds: input.customerIds || []
                    })
                });
            }
        },
        combos: {
            list() { return cached("combos"); },
            async save(input = {}) {
                const result = await request("/api/combos", {
                    method: "POST",
                    body: JSON.stringify({
                        id: input.id ? Number(input.id) : null,
                        name: input.name || "",
                        description: input.description || "",
                        specialPrice: Number(input.specialPrice || 0),
                        imageUrl: input.imageUrl || null,
                        isActive: input.isActive !== false,
                        items: (input.items || []).map(item => ({ productId: Number(item.productId), quantity: Number(item.quantity || 1) }))
                    })
                });
                await load("combos", "/api/combos", [], { force: true });
                return result;
            },
            async toggle(id) {
                await request(`/api/combos/${id}/toggle`, { method: "POST", body: JSON.stringify({}) });
                return load("combos", "/api/combos", [], { force: true });
            },
            async remove(id) {
                await request(`/api/combos/${id}`, { method: "DELETE" });
                return load("combos", "/api/combos", [], { force: true });
            }
        },
        users: {
            list() { return cached("users"); },
            async save(input = {}) {
                const payload = {
                    id: input.id ? Number(input.id) : null,
                    firstName: input.firstName || "",
                    lastName: input.lastName || "",
                    email: input.email || "",
                    phone: input.phone || "",
                    address: input.address || "",
                    role: input.role || "Cliente",
                    password: input.password || "",
                    isTestAccount: input.isTestAccount === true
                };

                const result = await request("/api/users", { method: "POST", body: JSON.stringify(payload) });
                await load("users", "/api/users", [], { force: true });
                return result;
            },
            async toggle(id) {
                await request(`/api/users/${id}/toggle`, { method: "POST", body: JSON.stringify({}) });
                const rows = await load("users", "/api/users", [], { force: true });
                return rows.find(user => Number(user.id) === Number(id));
            },
            async resetTwoFactor(id, password, code) {
                const result = await request(`/api/users/${id}/reset-two-factor`, {
                    method: "POST",
                    body: JSON.stringify({ password, code })
                });
                await load("users", "/api/users", [], { force: true });
                return result;
            },
            async resendConfirmation(id) {
                return request(`/api/users/${id}/resend-confirmation`, {
                    method: "POST",
                    body: JSON.stringify({})
                });
            }
        },
        roles: {
            list() { return cached("roles"); }
        },
        pos: {
            config() { return cached("posConfig", { iva: 0, frequentCustomerDiscount: 0, paymentMethods: [] }); },
            activeSession() { return activePosSession(); },
            cachedSessions() { return posSessionsCache; },
            async sessions() {
                await loadPosSessions();
                return posSessionsCache;
            },
            recentSales() {
                return request("/api/pos/sales");
            },
            searchProducts(query) {
                const q = String(query || "").toLowerCase();
                return api.inventory.sellable()
                    .filter(product =>
                        !q ||
                        String(product.code || product.sku || "").toLowerCase().includes(q) ||
                        String(product.description || product.item || "").toLowerCase().includes(q)
                    )
                    .map(product => ({
                        id: product.id,
                        code: product.code || product.sku,
                        description: product.description || product.item,
                        name: product.description || product.item,
                        price: product.price,
                        stock: product.stock,
                        imageUrl: productImageFor(product)
                    }));
            },
            async openSession(amount = 0) {
                const result = await request("/api/pos/open", { method: "POST", body: JSON.stringify({ amount: Number(amount) }) });
                await loadPosSessions({ force: true });
                return result;
            },
            async closeSession(id, declared = 0) {
                const result = await request("/api/pos/close", { method: "POST", body: JSON.stringify({ id: Number(id), declaredAmount: Number(declared) }) });
                await loadPosSessions({ force: true });
                return result;
            },
            async savePaymentMethod(input = {}) {
                const result = await request("/api/pos/payment-methods", {
                    method: "POST",
                    body: JSON.stringify({
                        id: input.id ? Number(input.id) : null,
                        name: input.name || "",
                        commissionRate: Number(input.commissionRate || 0),
                        isActive: input.isActive !== false,
                        account: input.account || ""
                    })
                });
                await load("posConfig", "/api/pos/config", {}, { force: true });
                return result;
            },
            async togglePaymentMethod(id) {
                await request(`/api/pos/payment-methods/${id}/toggle`, { method: "POST", body: JSON.stringify({}) });
                return load("posConfig", "/api/pos/config", {}, { force: true });
            },
            async creditNote(input = {}) {
                return request("/api/pos/credit-notes", {
                    method: "POST",
                    body: JSON.stringify({
                        saleId: Number(input.saleId || 0),
                        reason: input.reason || ""
                    })
                });
            },
            async sell(input = {}) {
                await loadPosSessions({ force: true });
                const session = activePosSession();
                if (!session) throw new Error("Debe abrir caja antes de confirmar ventas.");

                const items = Array.isArray(input.items) ? input.items : [];
                const combos = Array.isArray(input.combos) ? input.combos : [];
                if (!items.length && !combos.length) throw new Error("Agregue productos o combos al carrito antes de cobrar.");

                const products = api.inventory.list();
                const subtotalProducts = items.reduce((sum, item) => {
                    const product = products.find(row => Number(row.id) === Number(item.productId));
                    return sum + Number(product?.price || 0) * Number(item.quantity || 0);
                }, 0);
                const subtotalCombos = combos.reduce((sum, selection) => {
                    const combo = api.combos.list().find(row => Number(row.id) === Number(selection.comboId) && row.active);
                    return sum + Number(combo?.specialPrice || 0) * Number(selection.quantity || 0);
                }, 0);
                const subtotal = subtotalProducts + subtotalCombos;
                const customer = api.customers.matchForPos(input.customerName, input.customerEmail);
                const normalizeDiscountRate = (value) => {
                    const numeric = Number(value || 0);
                    if (!Number.isFinite(numeric) || numeric <= 0) return 0;
                    return Math.min(numeric > 1 ? numeric / 100 : numeric, 1);
                };
                const manualDiscountRate = normalizeDiscountRate(input.discountRate);
                const frequentDiscountRate = input.promotionId === 'frequent' && customer?.frequent ? Math.min(Math.max(Number(api.pos.config().frequentCustomerDiscount || 0), 0), 1) : 0;
                const discountRate = Math.max(manualDiscountRate, frequentDiscountRate);
                const taxRate = Number(api.pos.config().iva || 0);
                const discountedSubtotal = Math.max(0, subtotal - subtotal * discountRate);
                const tax = discountedSubtotal * taxRate;
                const total = discountedSubtotal + tax;

                const saleInput = {
                    customerName: input.customerName || "Cliente de mostrador",
                    customerEmail: input.customerEmail || null,
                    customerPhone: input.customerPhone || null,
                    paymentMethod: input.paymentMethod || "Efectivo",
                    subtotal,
                    discount: subtotal * manualDiscountRate,
                    tax,
                    total,
                    notes: null,
                    creditNoteCode: input.creditNoteCode || null,
                    promotionId: input.promotionId && input.promotionId !== 'frequent' ? Number(input.promotionId) : null,
                    applyFrequentDiscount: input.promotionId === 'frequent',
                    items: items.map(item => ({
                        productId: item.productId,
                        quantity: item.quantity,
                        unitPrice: products.find(row => Number(row.id) === Number(item.productId))?.price || 0
                    })),
                    combos: combos.map(combo => ({ comboId: Number(combo.comboId), quantity: Number(combo.quantity || 1) }))
                };

                const result = await request("/api/pos/sell", { method: "POST", body: JSON.stringify(saleInput) });
                Promise.allSettled([
                    loadPosSessions(),
                    load("inventory", "/api/inventory", [], { force: true }),
                    load("inventoryMovements", "/api/inventory/movements", [], { force: true })
                ]);
                return result;
            }
        },
        accounting: {
            overview() { return cached("accounting", { entries: [], expensesCount: 0, supplierPaymentsCount: 0 }); },
            entries() { return api.accounting.overview().entries || []; },
            expenses() { return Array.from({ length: Number(api.accounting.overview().expensesCount || 0) }); },
            supplierPayments() { return Array.from({ length: Number(api.accounting.overview().supplierPaymentsCount || 0) }); },
            async refresh() { return load("accounting", "/api/accounting", {}, { force: true }); },
            async addExpense(input = {}) {
                const result = await request("/api/accounting/expenses", {
                    method: "POST",
                    body: JSON.stringify({
                        description: input.description || "",
                        amount: Number(input.amount || 0),
                        account: input.account || "",
                        method: input.method || "Efectivo"
                    })
                });
                return result;
            },
            async addSupplierPayment(input = {}) {
                const result = await request("/api/accounting/supplier-payments", {
                    method: "POST",
                    body: JSON.stringify({
                        supplier: input.supplier || "",
                        amount: Number(input.amount || 0),
                        account: input.account || "",
                        method: input.method || ""
                    })
                });
                return result;
            },
            async reconcile() {
                return request("/api/accounting/reconcile-pos", { method: "POST", body: JSON.stringify({}) });
            },
            async dailyClose(type = "DIARIO") {
                return request("/api/accounting/daily-close", { method: "POST", body: JSON.stringify({ type }) });
            }
        },
        reports: {
            async load(type, start = "", end = "") {
                const params = new URLSearchParams();
                if (start) params.set("start", start);
                if (end) params.set("end", end);
                return request(`/api/reports/${type}${params.toString() ? `?${params}` : ""}`);
            },
            sales() { return { rows: [], totalIncome: 0, totalTransactions: 0 }; },
            inventory() {
                const rows = cached("inventory");
                return {
                    rows,
                    lowStock: rows.filter(x => (x.active ?? x.isActive ?? x.activo) && Number(x.stock) <= Number(x.minStock ?? x.min ?? 0)).length,
                    negativeStock: rows.filter(x => Number(x.stock) < 0).length
                };
            },
            users() { return { rows: cached("users"), activeUsers: cached("users").filter(x => x.active ?? x.isActive ?? x.activo).length }; },
            promotions() { return { rows: cached("promotions"), activePromotions: cached("promotions").filter(x => x.active).length }; },
            cashClosures() { return { rows: [], totalSales: 0 }; },
            orders() { return { rows: cached("orders"), totalOrders: cached("orders").length }; },
            exportCsv
        },
        logs() {
            return cached("logs");
        },
        geo: {
            origin() {
                const config = cached("posConfig", {});
                const defaultLat = 9.9142;
                const defaultLng = -84.0734;
                const lat = Number(config.originLatitude);
                const lng = Number(config.originLongitude);
                return {
                    name: config.originName || "BakeSmart Patri",
                    address: config.originAddress || "",
                    city: "San Jose",
                    country: "Costa Rica",
                    lat: Number.isFinite(lat) && lat !== 0 ? lat : defaultLat,
                    lng: Number.isFinite(lng) && lng !== 0 ? lng : defaultLng
                };
            },
            presets() {
                return [];
            },
            resolveDestination(address, preset = {}) {
                const origin = api.geo.origin();
                const lat = Number(preset.lat || preset.latitude);
                const lng = Number(preset.lng || preset.longitude);
                return {
                    lat: Number.isFinite(lat) ? lat : origin.lat,
                    lng: Number.isFinite(lng) ? lng : origin.lng,
                    name: address || preset.name || "Destino",
                    label: address || preset.name || "Destino",
                    country: preset.country || "Costa Rica"
                };
            }
        }
    };

    window.BakeSmartStore = api;
})();
