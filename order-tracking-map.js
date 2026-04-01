(function () {
  function isValidPosition(position) {
    return (
      position &&
      Number.isFinite(Number(position.lat)) &&
      Number.isFinite(Number(position.lng))
    );
  }

  function createOrderTrackingMap(options) {
    var opts = options || {};
    var state = {
      map: null,
      marker: null,
      tileLayer: null,
      tileLoadCount: 0,
      tileHealthTimer: null,
      mode: 'leaflet',
      iframe: null,
      containerId: opts.containerId || '',
      zoom: Number.isFinite(Number(opts.zoom)) ? Number(opts.zoom) : 16
    };

    function getContainer() {
      if (!state.containerId) return null;
      return document.getElementById(state.containerId);
    }

    function clearTileHealthTimer() {
      if (state.tileHealthTimer) {
        clearTimeout(state.tileHealthTimer);
        state.tileHealthTimer = null;
      }
    }

    function buildOsmEmbedUrl(lat, lng) {
      var delta = 0.01;
      var left = Number(lng) - delta;
      var right = Number(lng) + delta;
      var top = Number(lat) + delta;
      var bottom = Number(lat) - delta;
      return (
        'https://www.openstreetmap.org/export/embed.html?bbox=' +
        encodeURIComponent(left + ',' + bottom + ',' + right + ',' + top) +
        '&layer=mapnik&marker=' +
        encodeURIComponent(Number(lat) + ',' + Number(lng))
      );
    }

    function mountIframe(position) {
      var container = getContainer();
      if (!container || !isValidPosition(position)) return false;
      state.mode = 'iframe';
      container.innerHTML = '';
      state.iframe = document.createElement('iframe');
      state.iframe.title = 'Mapa da entrega';
      state.iframe.loading = 'lazy';
      state.iframe.referrerPolicy = 'no-referrer-when-downgrade';
      state.iframe.style.border = '0';
      state.iframe.style.width = '100%';
      state.iframe.style.height = '100%';
      state.iframe.src = buildOsmEmbedUrl(position.lat, position.lng);
      container.appendChild(state.iframe);
      return true;
    }

    function mountLeaflet(position, withMarker) {
      var container = getContainer();
      if (!container || !window.L || !isValidPosition(position)) return false;

      if (state.map) {
        update(position, { withMarker: withMarker });
        return true;
      }

      state.map = window.L.map(container, {
        zoomAnimation: false,
        fadeAnimation: false,
        markerZoomAnimation: false
      }).setView(
        [Number(position.lat), Number(position.lng)],
        state.zoom,
        { animate: false }
      );

      var osm = window.L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '&copy; OpenStreetMap'
      });
      var carto = window.L.tileLayer('https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png', {
        attribution: '&copy; OpenStreetMap &copy; CARTO'
      });
      var switched = false;

      osm.on('tileerror', function () {
        if (switched || !state.map) return;
        switched = true;
        try { state.map.removeLayer(osm); } catch (_err) {}
        carto.addTo(state.map);
        state.tileLayer = carto;
      });
      osm.on('tileload', function () {
        state.tileLoadCount += 1;
      });

      osm.addTo(state.map);
      state.tileLayer = osm;
      state.tileLoadCount = 0;
      clearTileHealthTimer();
      state.tileHealthTimer = setTimeout(function () {
        if (state.tileLoadCount > 0 || !state.map) return;
        var currentPos = { lat: Number(position.lat), lng: Number(position.lng) };
        destroy();
        mountIframe(currentPos);
      }, 3000);

      if (withMarker) {
        state.marker = window.L.marker([Number(position.lat), Number(position.lng)]).addTo(state.map);
      }
      return true;
    }

    function mount(position, opts) {
      if (!isValidPosition(position)) return false;
      var withMarker = !(opts && opts.withMarker === false);
      if (!window.L) return mountIframe(position);
      state.mode = 'leaflet';
      return mountLeaflet(position, withMarker);
    }

    function update(position, opts) {
      if (!isValidPosition(position)) return false;
      var withMarker = !(opts && opts.withMarker === false);

      if (state.mode === 'iframe') {
        if (!state.iframe) return mountIframe(position);
        state.iframe.src = buildOsmEmbedUrl(position.lat, position.lng);
        return true;
      }

      if (!state.map) return mount(position, opts);

      var lat = Number(position.lat);
      var lng = Number(position.lng);
      state.map.setView([lat, lng], state.zoom, { animate: false });

      if (withMarker) {
        if (!state.marker) state.marker = window.L.marker([lat, lng]).addTo(state.map);
        else state.marker.setLatLng([lat, lng]);
      }

      try { state.map.invalidateSize(false); } catch (_err) {}
      return true;
    }

    function destroy() {
      clearTileHealthTimer();

      if (state.map) {
        try { state.map.stop(); } catch (_err) {}
      }
      if (state.tileLayer && state.map) {
        try { state.map.removeLayer(state.tileLayer); } catch (_err) {}
        state.tileLayer = null;
      }
      if (state.marker) {
        try { state.marker.remove(); } catch (_err) {}
        state.marker = null;
      }
      if (state.map) {
        try { state.map.off(); } catch (_err) {}
        try { state.map.remove(); } catch (_err) {}
        state.map = null;
      }
      if (state.iframe) {
        try { state.iframe.remove(); } catch (_err) {}
        state.iframe = null;
      }
      state.mode = 'leaflet';
      state.tileLoadCount = 0;
    }

    return {
      mount: mount,
      update: update,
      destroy: destroy
    };
  }

  window.OrderTrackingMap = {
    create: createOrderTrackingMap
  };
})();
