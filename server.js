/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 * Ramón Electrónica 🇻🇪 IoT Platform
 * Broker de Mensajería MQTT / WebSocket Dual de alto rendimiento para Render.com
 */

const aedes = require('aedes')();
const httpServer = require('http').createServer();
const wsStream = require('websocket-stream');
const WebSocket = require('ws');

// Render define el puerto usando la variable de entorno 'PORT' de manera dinámica
const PORT = process.env.PORT || 3000;

// Set para registrar clientes activos de tipo WebSocket Raw (PWA WebApp)
const rawClients = new Set();

// 1. Instanciamos el servidor de WebSocket de Aedes (MQTT) con noServer: true
const wssMQTT = new WebSocket.Server({ noServer: true });
wsStream.createServer({ server: wssMQTT }, aedes.handle);

// 2. Instanciamos el servidor de WebSocket Raw para la WebApp con noServer: true
const wssRaw = new WebSocket.Server({ noServer: true });

// Interceptamos la petición de mejora de protocolo HTTP 'upgrade' para enrutar según la ruta del URL
httpServer.on('upgrade', function (request, socket, head) {
  const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  if (pathname === '/ws') {
    // Si la conexión apunta a /ws, se delega al servidor WebSocket tradicional para la WebApp
    wssRaw.handleUpgrade(request, socket, head, function (ws) {
      wssRaw.emit('connection', ws, request);
    });
  } else {
    // En cualquier otra ruta se delega al Broker MQTT Aedes (para los ESP32 que usan MQTT over WebSockets)
    wssMQTT.handleUpgrade(request, socket, head, function (ws) {
      wssMQTT.emit('connection', ws, request);
    });
  }
});

// Opcional: Configuración de Autenticación de Módulos ESP32 en el Broker MQTT Aedes
const MQTT_USER = process.env.MQTT_USER || 'ramon_esp32';
const MQTT_PASS = process.env.MQTT_PASS || 'control_seguro_panas';

aedes.authenticate = function (client, username, password, callback) {
  const passStr = password ? password.toString() : '';
  if (!username && !password) {
    console.log(`⚠️ Cliente MQTT '${client.id}' conectado sin credenciales explícitas.`);
    return callback(null, true);
  }
  
  if (username === MQTT_USER && passStr === MQTT_PASS) {
    return callback(null, true);
  } else {
    console.log(`❌ Intento de autenticación MQTT fallido para el cliente: ${client.id}`);
    const error = new Error('Auth error');
    error.returnCode = 4; // Bad username or password
    return callback(error, null);
  }
};

// --- CONFIGURACIÓN DEL SERVIDOR WEBSOCKET RAW (Para la WebApp PWA) ---
wssRaw.on('connection', function (ws, req) {
  rawClients.add(ws);
  console.log(`🔌 Cliente WebApp conectado vía WebSocket Raw (/ws). Conectados: ${rawClients.size}`);

  ws.on('message', function (message) {
    const msgStr = message.toString();
    console.log(`✉️ Mensaje recibido en Raw WebSocket (/ws): ${msgStr}`);

    // 1. Reemitir el mensaje a todas las demás instancias de la WebApp abiertas
    for (const client of rawClients) {
      if (client !== ws && client.readyState === WebSocket.OPEN) {
        client.send(msgStr);
      }
    }

    // 2. Puente: Procesar y publicar el estado del dispositivo al Broker MQTT Aedes
    try {
      let id, state;
      // Probar si viene en JSON formateado por la WebApp
      try {
        const data = JSON.parse(msgStr);
        if (data && data.id && data.state) {
          id = data.id;
          state = data.state;
        }
      } catch (errJson) {
        // Formato alternativo de texto plano "dev-1:ON"
        if (msgStr.includes(':')) {
          const parts = msgStr.split(':');
          id = parts[0].trim();
          state = parts[1].trim();
        }
      }

      if (id && state) {
        const mqttTopic = `ramon/devices/${id}`;
        console.log(`🌉 [Puente WS -> MQTT] Publicando en Aedes [${mqttTopic}]: ${state}`);
        
        aedes.publish({
          topic: mqttTopic,
          payload: Buffer.from(state),
          qos: 0,
          retain: false
        }, (err) => {
          if (err) console.error('Error puenteando publicación a Aedes:', err);
        });

        // También publicamos de manera global por si el ESP32 escucha el canal general de estado
        aedes.publish({
          topic: 'ramon/devices/state',
          payload: Buffer.from(`${id}:${state}`),
          qos: 0,
          retain: false
        });
      }
    } catch (err) {
      console.error('❌ Error gestionando mensaje en puente WS -> MQTT:', err);
    }
  });

  ws.on('close', function () {
    rawClients.delete(ws);
    console.log(`💤 Cliente WebApp desconectado de WS Raw. Conectados: ${rawClients.size}`);
  });

  ws.on('error', function (err) {
    console.error('🔥 Error en el socket Raw WS:', err);
  });
});

// --- ENLACE LOGS Y PUENTE MQTT AEDES -> WEBSOCKET RAW ---

// Al conectarse un cliente MQTT (ejemplo ESP32)
aedes.on('client', function (client) {
  console.log(`🔌 Cliente MQTT Conectado: \x1b[32m${client ? client.id : 'Desconocido'}\x1b[0m`);
});

// Al desconectarse un cliente MQTT
aedes.on('clientDisconnect', function (client) {
  console.log(`💤 Cliente MQTT Desconectado: \x1b[31m${client ? client.id : 'Desconocido'}\x1b[0m`);
});

// Al publicarse un mensaje vía MQTT (ejemplo: ESP32 actualizando un switch de estado)
aedes.on('publish', function (packet, client) {
  if (packet && packet.topic.startsWith('$SYS')) return; // Filtrar logs ruidosos del broker
  
  const payloadStr = packet.payload ? packet.payload.toString() : '';
  const clientName = client ? client.id : 'Broker Local';
  
  console.log(`✉️ Mensaje MQTT [${packet.topic}] de [${clientName}]: ${payloadStr}`);

  // Reenviar actualizaciones originadas en MQTT a todos los clientes de la PWA WebApp
  if (packet.topic.startsWith('ramon/devices')) {
    const topicParts = packet.topic.split('/');
    let id = topicParts[topicParts.length - 1]; // Extraemos panel id de 'ramon/devices/dev-1'
    let state = payloadStr;

    // Si es del canal de telemetría unificado y tiene formato id:state
    if (id === 'state' && payloadStr.includes(':')) {
      const parts = payloadStr.split(':');
      id = parts[0].trim();
      state = parts[1].trim();
    }

    if (id && (state === 'ON' || state === 'OFF')) {
      const dataToSend = JSON.stringify({
        id: id,
        state: state,
        sender: 'MQTT_Broker'
      });
      const textToSend = `${id}:${state}`;

      console.log(`🌉 [Puente MQTT -> WS] Reenviando sensor/relevador [${id}] -> ${state} a clientes WebApp Raw`);

      for (const rawClient of rawClients) {
        if (rawClient.readyState === WebSocket.OPEN) {
          rawClient.send(dataToSend);
          rawClient.send(textToSend); // Enviamos texto plano para máxima tolerancia
        }
      }
    }
  }
});

// Al suscribirse a un tema de control/telemetría
aedes.on('subscribe', function (subscriptions, client) {
  const clientName = client ? client.id : 'Desconocido';
  subscriptions.forEach(sub => {
    console.log(`👀 Cliente MQTT [${clientName}] suscrito al canal: ${sub.topic}`);
  });
});

process.on('uncaughtException', (err) => {
  console.error('🔥 Error crítico sin capturar encontrado:', err);
});

// Iniciamos el servidor HTTP para enrutar flujos duales
httpServer.listen(PORT, '0.0.0.0', function () {
  console.log('===================================================');
  console.log(`🚀 Ramón Electrónica - Servidor MQTT/WS Dual Iniciado`);
  console.log(`📡 Puerto de Escucha para todo tráfico: ${PORT}`);
  console.log(`💡 Enlace WebApp: wss://[su-app].onrender.com/ws`);
  console.log(`💡 Enlace ESP32 MQTT: wss://[su-app].onrender.com/`);
  console.log('===================================================');
});
