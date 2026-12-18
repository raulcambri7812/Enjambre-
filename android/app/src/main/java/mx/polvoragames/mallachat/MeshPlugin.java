package mx.polvoragames.mallachat;

import android.Manifest;
import android.annotation.SuppressLint;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothGatt;
import android.bluetooth.BluetoothGattCallback;
import android.bluetooth.BluetoothGattCharacteristic;
import android.bluetooth.BluetoothGattDescriptor;
import android.bluetooth.BluetoothGattServer;
import android.bluetooth.BluetoothGattServerCallback;
import android.bluetooth.BluetoothGattService;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothProfile;
import android.bluetooth.le.AdvertiseCallback;
import android.bluetooth.le.AdvertiseData;
import android.bluetooth.le.AdvertiseSettings;
import android.bluetooth.le.BluetoothLeAdvertiser;
import android.bluetooth.le.BluetoothLeScanner;
import android.bluetooth.le.ScanCallback;
import android.bluetooth.le.ScanFilter;
import android.bluetooth.le.ScanResult;
import android.bluetooth.le.ScanSettings;
import android.content.Context;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelUuid;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

/**
 * Malla Bluetooth LE sin internet.
 *
 * Cada teléfono hace dos cosas a la vez:
 *  - Servidor: se anuncia con un servicio propio y recibe mensajes de otros.
 *  - Cliente: escanea ese servicio y se conecta a los teléfonos que encuentra.
 *
 * Cada mensaje lleva un ID único y un TTL. Al recibir un mensaje nuevo, el teléfono
 * lo entrega a la app y lo reenvía a sus otros vecinos con TTL-1. Los IDs repetidos
 * se descartan. Así el mensaje salta de teléfono en teléfono.
 */
@CapacitorPlugin(
    name = "Mesh",
    permissions = {
        @Permission(
            alias = "bluetooth",
            strings = {
                Manifest.permission.BLUETOOTH_SCAN,
                Manifest.permission.BLUETOOTH_ADVERTISE,
                Manifest.permission.BLUETOOTH_CONNECT
            }
        ),
        @Permission(alias = "location", strings = { Manifest.permission.ACCESS_FINE_LOCATION })
    }
)
@SuppressLint("MissingPermission")
@SuppressWarnings("deprecation")
public class MeshPlugin extends Plugin {

    private static final UUID SERVICE_UUID = UUID.fromString("6e5a7c10-5d4b-4c1a-9a77-3b1f0c2d4e01");
    private static final UUID CHAR_UUID = UUID.fromString("6e5a7c11-5d4b-4c1a-9a77-3b1f0c2d4e01");
    private static final UUID CCCD_UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb");

    private static final int PACKET_VERSION = 1;
    private static final int HEADER_SIZE = 18; // ver(1) ttl(1) id(8) ts(8)
    private static final int INITIAL_TTL = 7;
    private static final int MAX_CLIENT_CONNECTIONS = 4;
    private static final int WANTED_MTU = 185;
    private static final int SEEN_LIMIT = 2000;
    private static final long WATCHDOG_MS = 3000;
    private static final long BUSY_TIMEOUT_MS = 2500;
    private static final long CONNECT_TIMEOUT_MS = 12000;

    private final Handler handler = new Handler(Looper.getMainLooper());

    private BluetoothAdapter adapter;
    private BluetoothManager manager;
    private BluetoothLeAdvertiser advertiser;
    private BluetoothLeScanner scanner;
    private BluetoothGattServer gattServer;
    private BluetoothGattCharacteristic serverChar;

    private boolean running = false;
    private boolean advertising = false;
    private boolean scanning = false;
    private int nextTransferId = 0;

    // Vecinos: clave "c:<mac>" (yo me conecté a él) o "s:<mac>" (él se conectó a mí)
    private final Map<String, Peer> peers = new HashMap<>();
    // Conexiones de cliente en proceso (para no abrir dos veces la misma)
    private final Map<String, Long> connecting = new HashMap<>();
    private final Set<String> seen = Collections.newSetFromMap(new LinkedHashMap<String, Boolean>() {
        @Override
        protected boolean removeEldestEntry(Map.Entry<String, Boolean> eldest) {
            return size() > SEEN_LIMIT;
        }
    });

    private static class Reassembly {
        final int count;
        final byte[][] parts;
        int received = 0;
        Reassembly(int count) {
            this.count = count;
            this.parts = new byte[count][];
        }
    }

    private static class Peer {
        final String key;
        final BluetoothDevice device;
        final BluetoothGatt gatt; // null si es una conexión de servidor
        BluetoothGattCharacteristic remoteChar; // característica remota (solo clientes)
        boolean ready = false;
        boolean busy = false;
        long busySince = 0;
        int mtu = 23;
        final ArrayDeque<byte[]> queue = new ArrayDeque<>();
        final Map<Integer, Reassembly> reassembly = new HashMap<>();

        Peer(String key, BluetoothDevice device, BluetoothGatt gatt) {
            this.key = key;
            this.device = device;
            this.gatt = gatt;
        }
    }

    // ------------------------------------------------------------------
    // API hacia JavaScript
    // ------------------------------------------------------------------

    @PluginMethod
    public void start(PluginCall call) {
        List<String> needed = new ArrayList<>();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            if (getPermissionState("bluetooth") != com.getcapacitor.PermissionState.GRANTED) needed.add("bluetooth");
        } else {
            if (getPermissionState("location") != com.getcapacitor.PermissionState.GRANTED) needed.add("location");
        }
        if (!needed.isEmpty()) {
            requestPermissionForAliases(needed.toArray(new String[0]), call, "permisosCallback");
            return;
        }
        iniciar(call);
    }

    @PermissionCallback
    private void permisosCallback(PluginCall call) {
        boolean ok;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            ok = getPermissionState("bluetooth") == com.getcapacitor.PermissionState.GRANTED;
        } else {
            ok = getPermissionState("location") == com.getcapacitor.PermissionState.GRANTED;
        }
        if (!ok) {
            call.reject("Sin permiso de Bluetooth. Actívalo en Ajustes > Apps > Malla Chat > Permisos.");
            return;
        }
        iniciar(call);
    }

    private void iniciar(PluginCall call) {
        handler.post(() -> iniciarEnPrincipal(call));
    }

    private void iniciarEnPrincipal(PluginCall call) {
        Context ctx = getContext();
        manager = (BluetoothManager) ctx.getSystemService(Context.BLUETOOTH_SERVICE);
        adapter = manager != null ? manager.getAdapter() : null;
        if (adapter == null) {
            call.reject("Este teléfono no tiene Bluetooth.");
            return;
        }
        if (!adapter.isEnabled()) {
            call.reject("Activa el Bluetooth para usar la malla.");
            return;
        }
        if (running) {
            call.resolve(estado());
            return;
        }
        running = true;
        abrirServidor();
        empezarAnuncio();
        empezarEscaneo();
        handler.postDelayed(watchdog, WATCHDOG_MS);
        emitirEstado();
        call.resolve(estado());
    }

    @PluginMethod
    public void stop(PluginCall call) {
        handler.post(() -> {
            detener();
            call.resolve();
        });
    }

    @PluginMethod
    public void status(PluginCall call) {
        handler.post(() -> call.resolve(estado()));
    }

    /** Envía un mensaje por la malla. Si ya lo vimos (mismo ID) no hace nada. */
    @PluginMethod
    public void send(PluginCall call) {
        final String idHex = call.getString("msgId", "");
        final String nick = call.getString("nick", "");
        final String text = call.getString("text", "");
        final long ts = call.getLong("ts", System.currentTimeMillis());
        int ttlIn = call.getInt("ttl", INITIAL_TTL);
        if (idHex == null || idHex.length() != 16 || text == null || text.isEmpty()) {
            call.reject("Mensaje inválido.");
            return;
        }
        final int ttl = Math.max(1, Math.min(INITIAL_TTL, ttlIn));
        // Todo el estado de la malla se toca solo desde el hilo principal.
        handler.post(() -> {
            if (!running) {
                call.reject("La malla Bluetooth no está activa.");
                return;
            }
            byte[] packet = armarPaquete(idHex, ttl, ts, nick == null ? "" : nick, text);
            if (packet == null) {
                call.reject("Mensaje inválido.");
                return;
            }
            boolean nuevo = seen.add(idHex);
            if (nuevo) {
                enviarATodos(packet, null);
            }
            JSObject r = new JSObject();
            r.put("enviado", nuevo);
            r.put("vecinos", contarListos());
            call.resolve(r);
        });
    }

    // ------------------------------------------------------------------
    // Estado
    // ------------------------------------------------------------------

    private int contarListos() {
        int n = 0;
        for (Peer p : peers.values()) if (p.ready) n++;
        return n;
    }

    private JSObject estado() {
        JSObject o = new JSObject();
        o.put("activo", running);
        o.put("anunciando", advertising);
        o.put("escaneando", scanning);
        o.put("vecinos", contarListos());
        return o;
    }

    private void emitirEstado() {
        notifyListeners("estado", estado());
    }

    // ------------------------------------------------------------------
    // Servidor GATT (recibir de quienes se conectan a mí)
    // ------------------------------------------------------------------

    private void abrirServidor() {
        gattServer = manager.openGattServer(getContext(), serverCallback);
        if (gattServer == null) return;
        BluetoothGattService service = new BluetoothGattService(SERVICE_UUID, BluetoothGattService.SERVICE_TYPE_PRIMARY);
        serverChar = new BluetoothGattCharacteristic(
            CHAR_UUID,
            BluetoothGattCharacteristic.PROPERTY_WRITE
                | BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE
                | BluetoothGattCharacteristic.PROPERTY_NOTIFY,
            BluetoothGattCharacteristic.PERMISSION_WRITE
        );
        BluetoothGattDescriptor cccd = new BluetoothGattDescriptor(
            CCCD_UUID,
            BluetoothGattDescriptor.PERMISSION_READ | BluetoothGattDescriptor.PERMISSION_WRITE
        );
        serverChar.addDescriptor(cccd);
        service.addCharacteristic(serverChar);
        gattServer.addService(service);
    }

    private final BluetoothGattServerCallback serverCallback = new BluetoothGattServerCallback() {
        @Override
        public void onConnectionStateChange(BluetoothDevice device, int status, int newState) {
            handler.post(() -> {
                String key = "s:" + device.getAddress();
                if (newState == BluetoothProfile.STATE_CONNECTED) {
                    if (!peers.containsKey(key)) peers.put(key, new Peer(key, device, null));
                } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                    quitarPeer(key);
                }
            });
        }

        @Override
        public void onMtuChanged(BluetoothDevice device, int mtu) {
            handler.post(() -> {
                Peer p = peers.get("s:" + device.getAddress());
                if (p != null) p.mtu = mtu;
            });
        }

        @Override
        public void onDescriptorWriteRequest(BluetoothDevice device, int requestId, BluetoothGattDescriptor descriptor,
                                             boolean preparedWrite, boolean responseNeeded, int offset, byte[] value) {
            if (responseNeeded && gattServer != null) {
                gattServer.sendResponse(device, requestId, android.bluetooth.BluetoothGatt.GATT_SUCCESS, offset, value);
            }
            if (CCCD_UUID.equals(descriptor.getUuid())) {
                final boolean on = value != null && value.length > 0 && value[0] != 0;
                handler.post(() -> {
                    Peer p = peers.get("s:" + device.getAddress());
                    if (p != null) {
                        p.ready = on;
                        emitirEstado();
                        if (on) bombear(p);
                    }
                });
            }
        }

        @Override
        public void onCharacteristicWriteRequest(BluetoothDevice device, int requestId, BluetoothGattCharacteristic characteristic,
                                                 boolean preparedWrite, boolean responseNeeded, int offset, byte[] value) {
            if (responseNeeded && gattServer != null) {
                gattServer.sendResponse(device, requestId, android.bluetooth.BluetoothGatt.GATT_SUCCESS, offset, value);
            }
            if (value == null) return;
            final byte[] copia = Arrays.copyOf(value, value.length);
            handler.post(() -> {
                String key = "s:" + device.getAddress();
                Peer p = peers.get(key);
                if (p == null) {
                    p = new Peer(key, device, null);
                    peers.put(key, p);
                }
                recibirFragmento(p, copia);
            });
        }

        @Override
        public void onNotificationSent(BluetoothDevice device, int status) {
            handler.post(() -> {
                Peer p = peers.get("s:" + device.getAddress());
                if (p != null) {
                    p.busy = false;
                    bombear(p);
                }
            });
        }
    };

    // ------------------------------------------------------------------
    // Anuncio y escaneo
    // ------------------------------------------------------------------

    private void empezarAnuncio() {
        advertiser = adapter.getBluetoothLeAdvertiser();
        if (advertiser == null || !adapter.isMultipleAdvertisementSupported()) {
            advertising = false; // este teléfono solo podrá escanear y conectarse
            return;
        }
        AdvertiseSettings settings = new AdvertiseSettings.Builder()
            .setAdvertiseMode(AdvertiseSettings.ADVERTISE_MODE_BALANCED)
            .setTxPowerLevel(AdvertiseSettings.ADVERTISE_TX_POWER_HIGH)
            .setConnectable(true)
            .setTimeout(0)
            .build();
        AdvertiseData data = new AdvertiseData.Builder()
            .setIncludeDeviceName(false)
            .addServiceUuid(new ParcelUuid(SERVICE_UUID))
            .build();
        advertiser.startAdvertising(settings, data, advertiseCallback);
    }

    private final AdvertiseCallback advertiseCallback = new AdvertiseCallback() {
        @Override
        public void onStartSuccess(AdvertiseSettings settingsInEffect) {
            advertising = true;
            emitirEstado();
        }

        @Override
        public void onStartFailure(int errorCode) {
            advertising = false;
            emitirEstado();
        }
    };

    private void empezarEscaneo() {
        scanner = adapter.getBluetoothLeScanner();
        if (scanner == null) return;
        ScanFilter filter = new ScanFilter.Builder().setServiceUuid(new ParcelUuid(SERVICE_UUID)).build();
        ScanSettings settings = new ScanSettings.Builder()
            .setScanMode(ScanSettings.SCAN_MODE_BALANCED)
            .build();
        scanner.startScan(Collections.singletonList(filter), settings, scanCallback);
        scanning = true;
    }

    private final ScanCallback scanCallback = new ScanCallback() {
        @Override
        public void onScanResult(int callbackType, ScanResult result) {
            final BluetoothDevice device = result.getDevice();
            handler.post(() -> conectarA(device));
        }

        @Override
        public void onScanFailed(int errorCode) {
            scanning = false;
            emitirEstado();
        }
    };

    // ------------------------------------------------------------------
    // Cliente GATT (conectarme a otros)
    // ------------------------------------------------------------------

    private int contarClientes() {
        int n = 0;
        for (String k : peers.keySet()) if (k.startsWith("c:")) n++;
        return n + connecting.size();
    }

    private void conectarA(BluetoothDevice device) {
        if (!running) return;
        String addr = device.getAddress();
        if (peers.containsKey("c:" + addr) || connecting.containsKey(addr)) return;
        if (contarClientes() >= MAX_CLIENT_CONNECTIONS) return;
        connecting.put(addr, System.currentTimeMillis());
        BluetoothGatt gatt;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            gatt = device.connectGatt(getContext(), false, clientCallback, BluetoothDevice.TRANSPORT_LE);
        } else {
            gatt = device.connectGatt(getContext(), false, clientCallback);
        }
        if (gatt == null) connecting.remove(addr);
    }

    private final BluetoothGattCallback clientCallback = new BluetoothGattCallback() {
        @Override
        public void onConnectionStateChange(BluetoothGatt gatt, int status, int newState) {
            final String addr = gatt.getDevice().getAddress();
            if (newState == BluetoothProfile.STATE_CONNECTED && status == BluetoothGatt.GATT_SUCCESS) {
                handler.post(() -> {
                    connecting.remove(addr);
                    String key = "c:" + addr;
                    peers.put(key, new Peer(key, gatt.getDevice(), gatt));
                });
                if (!gatt.requestMtu(WANTED_MTU)) gatt.discoverServices();
            } else {
                handler.post(() -> {
                    connecting.remove(addr);
                    quitarPeer("c:" + addr);
                });
                gatt.close();
            }
        }

        @Override
        public void onMtuChanged(BluetoothGatt gatt, int mtu, int status) {
            final String addr = gatt.getDevice().getAddress();
            handler.post(() -> {
                Peer p = peers.get("c:" + addr);
                if (p != null && status == BluetoothGatt.GATT_SUCCESS) p.mtu = mtu;
            });
            gatt.discoverServices();
        }

        @Override
        public void onServicesDiscovered(BluetoothGatt gatt, int status) {
            BluetoothGattService service = gatt.getService(SERVICE_UUID);
            BluetoothGattCharacteristic ch = service != null ? service.getCharacteristic(CHAR_UUID) : null;
            if (status != BluetoothGatt.GATT_SUCCESS || ch == null) {
                gatt.disconnect();
                return;
            }
            final String addr = gatt.getDevice().getAddress();
            handler.post(() -> {
                Peer p = peers.get("c:" + addr);
                if (p != null) p.remoteChar = ch;
            });
            gatt.setCharacteristicNotification(ch, true);
            BluetoothGattDescriptor cccd = ch.getDescriptor(CCCD_UUID);
            if (cccd == null) {
                gatt.disconnect();
                return;
            }
            cccd.setValue(BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE);
            gatt.writeDescriptor(cccd);
        }

        @Override
        public void onDescriptorWrite(BluetoothGatt gatt, BluetoothGattDescriptor descriptor, int status) {
            final String addr = gatt.getDevice().getAddress();
            handler.post(() -> {
                Peer p = peers.get("c:" + addr);
                if (p == null) return;
                if (status == BluetoothGatt.GATT_SUCCESS) {
                    p.ready = true;
                    emitirEstado();
                    bombear(p);
                } else {
                    gatt.disconnect();
                }
            });
        }

        @Override
        public void onCharacteristicChanged(BluetoothGatt gatt, BluetoothGattCharacteristic characteristic) {
            byte[] v = characteristic.getValue();
            if (v == null) return;
            final byte[] copia = Arrays.copyOf(v, v.length);
            final String addr = gatt.getDevice().getAddress();
            handler.post(() -> {
                Peer p = peers.get("c:" + addr);
                if (p != null) recibirFragmento(p, copia);
            });
        }

        @Override
        public void onCharacteristicWrite(BluetoothGatt gatt, BluetoothGattCharacteristic characteristic, int status) {
            final String addr = gatt.getDevice().getAddress();
            handler.post(() -> {
                Peer p = peers.get("c:" + addr);
                if (p != null) {
                    p.busy = false;
                    bombear(p);
                }
            });
        }
    };

    private void quitarPeer(String key) {
        Peer p = peers.remove(key);
        if (p != null) {
            if (p.gatt != null) {
                try { p.gatt.close(); } catch (Exception ignored) { }
            }
            emitirEstado();
        }
    }

    // ------------------------------------------------------------------
    // Paquetes, fragmentos y reenvío
    // ------------------------------------------------------------------

    private static byte[] hexABytes(String hex) {
        int n = hex.length() / 2;
        byte[] out = new byte[n];
        for (int i = 0; i < n; i++) {
            int hi = Character.digit(hex.charAt(2 * i), 16);
            int lo = Character.digit(hex.charAt(2 * i + 1), 16);
            if (hi < 0 || lo < 0) return null;
            out[i] = (byte) ((hi << 4) | lo);
        }
        return out;
    }

    private static String bytesAHex(byte[] b, int off, int len) {
        StringBuilder sb = new StringBuilder();
        for (int i = off; i < off + len; i++) sb.append(String.format("%02x", b[i]));
        return sb.toString();
    }

    private byte[] armarPaquete(String idHex, int ttl, long ts, String nick, String text) {
        byte[] id = hexABytes(idHex);
        if (id == null || id.length != 8) return null;
        byte[] nickB = nick.getBytes(StandardCharsets.UTF_8);
        byte[] textB = text.getBytes(StandardCharsets.UTF_8);
        if (nickB.length > 60) nickB = Arrays.copyOf(nickB, 60);
        if (textB.length > 900) textB = Arrays.copyOf(textB, 900);
        ByteBuffer bb = ByteBuffer.allocate(HEADER_SIZE + nickB.length + 1 + textB.length);
        bb.put((byte) PACKET_VERSION);
        bb.put((byte) ttl);
        bb.put(id);
        bb.putLong(ts);
        bb.put(nickB);
        bb.put((byte) 0);
        bb.put(textB);
        return bb.array();
    }

    /** Pone el paquete en la cola de todos los vecinos listos, menos el que lo mandó. */
    private void enviarATodos(byte[] packet, String exceptoKey) {
        for (Peer p : new ArrayList<>(peers.values())) {
            if (!p.ready) continue;
            if (p.key.equals(exceptoKey)) continue;
            encolar(p, packet);
        }
    }

    private void encolar(Peer p, byte[] packet) {
        int payload = Math.max(17, Math.min(p.mtu, WANTED_MTU) - 3) - 3; // 3 bytes de cabecera de fragmento
        int count = (packet.length + payload - 1) / payload;
        if (count > 255) return;
        int transferId = (nextTransferId++) & 0xFF;
        for (int i = 0; i < count; i++) {
            int from = i * payload;
            int to = Math.min(packet.length, from + payload);
            byte[] frame = new byte[3 + (to - from)];
            frame[0] = (byte) transferId;
            frame[1] = (byte) i;
            frame[2] = (byte) count;
            System.arraycopy(packet, from, frame, 3, to - from);
            p.queue.add(frame);
        }
        bombear(p);
    }

    /** Manda el siguiente fragmento de la cola si no hay uno en vuelo. */
    private void bombear(Peer p) {
        if (!p.ready || p.busy || p.queue.isEmpty()) return;
        byte[] frame = p.queue.poll();
        p.busy = true;
        p.busySince = System.currentTimeMillis();
        boolean ok;
        try {
            if (p.gatt != null) {
                if (p.remoteChar == null) { p.busy = false; return; }
                p.remoteChar.setWriteType(BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT);
                p.remoteChar.setValue(frame);
                ok = p.gatt.writeCharacteristic(p.remoteChar);
            } else {
                if (gattServer == null || serverChar == null) { p.busy = false; return; }
                serverChar.setValue(frame);
                ok = gattServer.notifyCharacteristicChanged(p.device, serverChar, false);
            }
        } catch (Exception e) {
            ok = false;
        }
        if (!ok) {
            p.busy = false;
            // Reintento corto; el watchdog también destraba si algo queda colgado.
            p.queue.addFirst(frame);
            handler.postDelayed(() -> bombear(p), 80);
        }
    }

    private void recibirFragmento(Peer p, byte[] frame) {
        if (frame.length < 4) return;
        int transferId = frame[0] & 0xFF;
        int index = frame[1] & 0xFF;
        int count = frame[2] & 0xFF;
        if (count == 0 || index >= count) return;
        byte[] data = Arrays.copyOfRange(frame, 3, frame.length);
        if (count == 1) {
            procesarPaquete(p, data);
            return;
        }
        Reassembly r = p.reassembly.get(transferId);
        if (r == null || r.count != count) {
            r = new Reassembly(count);
            p.reassembly.put(transferId, r);
        }
        if (r.parts[index] == null) {
            r.parts[index] = data;
            r.received++;
        }
        if (r.received == r.count) {
            p.reassembly.remove(transferId);
            int total = 0;
            for (byte[] part : r.parts) total += part.length;
            byte[] full = new byte[total];
            int off = 0;
            for (byte[] part : r.parts) {
                System.arraycopy(part, 0, full, off, part.length);
                off += part.length;
            }
            procesarPaquete(p, full);
        }
        if (p.reassembly.size() > 16) p.reassembly.clear(); // evita acumular basura
    }

    private void procesarPaquete(Peer origen, byte[] packet) {
        if (packet.length < HEADER_SIZE + 2) return;
        if ((packet[0] & 0xFF) != PACKET_VERSION) return;
        int ttl = packet[1] & 0xFF;
        String idHex = bytesAHex(packet, 2, 8);
        if (!seen.add(idHex)) return; // ya lo teníamos
        long ts = ByteBuffer.wrap(packet, 10, 8).getLong();

        int sep = -1;
        for (int i = HEADER_SIZE; i < packet.length; i++) {
            if (packet[i] == 0) { sep = i; break; }
        }
        if (sep < 0) return;
        String nick = new String(packet, HEADER_SIZE, sep - HEADER_SIZE, StandardCharsets.UTF_8);
        String text = new String(packet, sep + 1, packet.length - sep - 1, StandardCharsets.UTF_8);

        JSObject o = new JSObject();
        o.put("msgId", idHex);
        o.put("nick", nick);
        o.put("text", text);
        o.put("ts", ts);
        o.put("saltos", Math.max(1, INITIAL_TTL + 1 - ttl));
        notifyListeners("message", o);

        if (ttl > 1) {
            byte[] relay = Arrays.copyOf(packet, packet.length);
            relay[1] = (byte) (ttl - 1);
            enviarATodos(relay, origen.key);
        }
    }

    // ------------------------------------------------------------------
    // Mantenimiento
    // ------------------------------------------------------------------

    private final Runnable watchdog = new Runnable() {
        @Override
        public void run() {
            if (!running) return;
            long now = System.currentTimeMillis();

            // Conexiones que nunca terminaron
            Iterator<Map.Entry<String, Long>> it = connecting.entrySet().iterator();
            while (it.hasNext()) {
                Map.Entry<String, Long> e = it.next();
                if (now - e.getValue() > CONNECT_TIMEOUT_MS) it.remove();
            }
            // Envíos trabados
            for (Peer p : new ArrayList<>(peers.values())) {
                if (p.busy && now - p.busySince > BUSY_TIMEOUT_MS) {
                    p.busy = false;
                }
                bombear(p);
            }
            // Si el usuario apagó el Bluetooth, avisar y parar
            if (adapter != null && !adapter.isEnabled()) {
                detener();
                return;
            }
            handler.postDelayed(this, WATCHDOG_MS);
        }
    };

    private void detener() {
        running = false;
        handler.removeCallbacks(watchdog);
        try {
            if (scanner != null) scanner.stopScan(scanCallback);
        } catch (Exception ignored) { }
        try {
            if (advertiser != null) advertiser.stopAdvertising(advertiseCallback);
        } catch (Exception ignored) { }
        for (Peer p : new ArrayList<>(peers.values())) {
            if (p.gatt != null) {
                try { p.gatt.disconnect(); p.gatt.close(); } catch (Exception ignored) { }
            }
        }
        peers.clear();
        connecting.clear();
        try {
            if (gattServer != null) {
                gattServer.clearServices();
                gattServer.close();
            }
        } catch (Exception ignored) { }
        gattServer = null;
        serverChar = null;
        scanning = false;
        advertising = false;
        emitirEstado();
    }

    @Override
    protected void handleOnDestroy() {
        detener();
        super.handleOnDestroy();
    }
}
