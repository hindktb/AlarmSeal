/*
  ALARMSEAL - ZAKARIA (Integration complete avec montage Hind)
  Firmware embarque ESP32 / Wokwi - Surveillance, NVS, HMAC-SHA-256 & MQTT
  ------------------------------------------------------------------------
  Fonctions materielles & acquisition (base Hind) :
  - DS18B20 sur GPIO 4 (temperature en dixiemes de degres C)
  - Potentiometre sur GPIO 34 (indice vibration 0..100)
  - LED rouge sur GPIO 25 (priorite stricte alerte > test_led 3 s)
  - Interrupteur sur GPIO 27 : LOW = coupure de liaison simulee
  - Cycle d'acquisition non bloquant toutes les 2 secondes
  - Hysteresis temperature (>= 70.0 C / <= 65.0 C) et vibration (>= 70 / <= 60)
  - Mesure invalide : maintien du dernier etat d'alerte de la voie

  Fonctions securite, persistance & reprise (module Zakaria) :
  - Journal circulaire persistant en flash NVS (Preferences, capacite 20)
  - Compteur persistant de pertes (dropped) en cas de saturation de file
  - Authentification a la source par chainage HMAC-SHA-256 (mbedtls)
  - Reprise ordonnee sur reconnexion : sync/summary puis envoi un par un
    des evenements en attente jusqu'a reception de l'ACK serveur

  Commandes moniteur serie (115200 bauds) :
  - status     : affiche l'etat courant et l'occupation de la file NVS
  - VECTORS    : genere les payloads JSON signes de reference pour Nadir
  - CAP3/CAP20 : reduit/restaure la file a 3 ou 20 places (Test 09)
  - SIM_ERR    : simule une lecture capteur invalide au cycle suivant (Test 10)
  - RESET_NVS  : efface la memoire flash NVS avant la demonstration

  SECURITE :
  Les identifiants Wi-Fi/MQTT et la cle HMAC_SECRET sont isoles dans
  secrets.h et ne doivent jamais figurer dans le lien Wokwi ni les captures.
*/
#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <PubSubClient.h>
#include <OneWire.h>
#include <DallasTemperature.h>
#include <Preferences.h>
#include <ArduinoJson.h>
#include "mbedtls/md.h"
#include "secrets.h"

// ============================================================================
// 1. BROCHES (IDENTIQUES AU MONTAGE DE HIND) & PARAMÈTRES MÉTIER
// ============================================================================
#define USE_TLS               0       // Passer à 1 pour le Test 10 (TLS)
#define DEVICE_ID             "moteur-01"
#define TOPIC_BASE            "alarmseal/moteur-01/"

static const uint8_t PIN_DS18B20     = 4;
static const uint8_t PIN_VIBRATION   = 34; // ADC1
static const uint8_t PIN_LED         = 25;
static const uint8_t PIN_LINK_SWITCH = 27; // LOW = coupure de liaison simulée

// Seuils d'hystérésis
static const int32_t TEMP_ON_DECI    = 700; // >= 70.0 °C
static const int32_t TEMP_OFF_DECI   = 650; // <= 65.0 °C
static const int32_t VIB_ON_IDX      = 70;  // >= 70 / 100
static const int32_t VIB_OFF_IDX     = 60;  // <= 60 / 100

// Temporisations non-bloquantes
static const unsigned long SAMPLE_INTERVAL_MS   = 2000UL;
static const unsigned long LED_TEST_DURATION_MS = 3000UL;
static const unsigned long ACK_TIMEOUT_MS       = 3000UL;
static const unsigned long SYNC_WAIT_FALLBACK   = 5000UL;
static const unsigned long WIFI_RETRY_MS        = 5000UL;
static const unsigned long MQTT_RETRY_MS        = 4000UL;

// File persistante NVS (20 événements max, réductible à 3 pour le Test 09)
#define HARD_MAX_QUEUE 20
uint8_t activeQueueCap = 20;

const char* ZERO_MAC = "0000000000000000000000000000000000000000000000000000000000000000";

// ============================================================================
// 2. STRUCTURES DE DONNÉES & ÉTAT PERSISTANT
// ============================================================================
struct AlarmEvent {
  uint32_t seq;
  char type[16];
  bool tempValid;
  int32_t tempDeciC;
  bool vibValid;
  int32_t vibIndex;
  bool offline;
  char prevMac[65];
  char mac[65];
};

// Variables sauvegardées en flash (NVS)
uint32_t lastSeq = 0;
uint32_t droppedCount = 0;
uint32_t bootCount = 0;
char lastMac[65];
uint8_t qHead = 0;
uint8_t qCount = 0;
AlarmEvent eventQueue[HARD_MAX_QUEUE];

// Variables d'exécution
bool temperatureAlarm = false;
bool vibrationAlarm = false;
bool temperatureValid = false;
bool vibrationValid = false;
int32_t currentTempDeci = 0;
int32_t currentVibIndex = 0;

bool ledTestActive = false;
unsigned long ledTestDeadline = 0;

bool linkWasOffline = false;
uint32_t sessionCounter = 0;
char currentLinkSession[32] = "sess-0-0";

bool summaryAnswered = false;
unsigned long mqttConnectedAtMs = 0;
bool waitingForAck = false;
unsigned long lastEventSentMs = 0;
unsigned long lastSampleMs = 0;
unsigned long lastWifiAttemptMs = 0;
unsigned long lastMqttAttemptMs = 0;
bool injectInvalidTempNextCycle = false;

OneWire oneWire(PIN_DS18B20);
DallasTemperature ds18b20(&oneWire);
Preferences prefs;

#if USE_TLS
  WiFiClientSecure netClient;
#else
  WiFiClient netClient;
#endif
PubSubClient mqtt(netClient);

// ============================================================================
// 3. HMAC-SHA-256 SUR TABLEAU JSON COMPACT UTF-8
// ============================================================================
void computeHmacSha256(const String& payload, char outHex[65]) {
  byte hmacResult[32];
  mbedtls_md_context_t ctx;
  mbedtls_md_init(&ctx);
  mbedtls_md_setup(&ctx, mbedtls_md_info_from_type(MBEDTLS_MD_SHA256), 1);
  mbedtls_md_hmac_starts(&ctx, (const unsigned char*)HMAC_SECRET, strlen(HMAC_SECRET));
  mbedtls_md_hmac_update(&ctx, (const unsigned char*)payload.c_str(), payload.length());
  mbedtls_md_hmac_finish(&ctx, hmacResult);
  mbedtls_md_free(&ctx);

  for (int i = 0; i < 32; i++) {
    sprintf(outHex + (i * 2), "%02x", hmacResult[i]);
  }
  outHex[64] = '\0';
}

String buildCanonicalEvent(uint32_t seq, const char* type, bool tValid, int32_t tDeci,
                           bool vValid, int32_t vIdx, bool offline, const char* pMac) {
  String s = "[\"event\",\"";
  s += DEVICE_ID;
  s += "\",";
  s += String(seq);
  s += ",\"";
  s += type;
  s += "\",";
  s += tValid ? String(tDeci) : "null";
  s += ",";
  s += vValid ? String(vIdx) : "null";
  s += ",";
  s += offline ? "true" : "false";
  s += ",\"";
  s += pMac;
  s += "\"]";
  return s;
}

String buildCanonicalSummary(const char* reqId, uint32_t lSeq, uint8_t pending,
                             uint32_t dropped, const char* lMac) {
  String s = "[\"summary\",\"";
  s += DEVICE_ID;
  s += "\",\"";
  s += reqId;
  s += "\",";
  s += String(lSeq);
  s += ",";
  s += String(pending);
  s += ",";
  s += String(dropped);
  s += ",\"";
  s += lMac;
  s += "\"]";
  return s;
}

// ============================================================================
// 4. PERSISTANCE NVS (PREFERENCES) & FILE CIRCULAIRE
// ============================================================================
void saveSlotToNvs(uint8_t idx) {
  char key[12];
  snprintf(key, sizeof(key), "ev_%u", idx);
  prefs.putBytes(key, &eventQueue[idx], sizeof(AlarmEvent));
}

void saveMetadataToNvs() {
  prefs.putUInt("last_seq", lastSeq);
  prefs.putUInt("dropped", droppedCount);
  prefs.putString("last_mac", lastMac);
  prefs.putUChar("q_head", qHead);
  prefs.putUChar("q_count", qCount);
}

void loadStateFromNvs() {
  prefs.begin("alarmseal", false);
  bootCount = prefs.getUInt("boot_cnt", 0) + 1;
  prefs.putUInt("boot_cnt", bootCount);

  lastSeq = prefs.getUInt("last_seq", 0);
  droppedCount = prefs.getUInt("dropped", 0);
  String savedMac = prefs.getString("last_mac", ZERO_MAC);
  strncpy(lastMac, savedMac.c_str(), 64);
  lastMac[64] = '\0';

  qHead = prefs.getUChar("q_head", 0);
  qCount = prefs.getUChar("q_count", 0);
  if (qHead >= HARD_MAX_QUEUE || qCount > HARD_MAX_QUEUE) {
    qHead = 0;
    qCount = 0;
  }

  for (uint8_t i = 0; i < HARD_MAX_QUEUE; i++) {
    char key[12];
    snprintf(key, sizeof(key), "ev_%u", i);
    if (prefs.getBytesLength(key) == sizeof(AlarmEvent)) {
      prefs.getBytes(key, &eventQueue[i], sizeof(AlarmEvent));
    }
  }

  Serial.printf("[NVS] Boot #%lu | last_seq=%lu | pending=%u | dropped=%lu\n",
                (unsigned long)bootCount, (unsigned long)lastSeq,
                qCount, (unsigned long)droppedCount);
}

bool isLinkOffline() {
  return digitalRead(PIN_LINK_SWITCH) == LOW;
}

void enqueueTransition(const char* evType) {
  if (qCount >= activeQueueCap) {
    droppedCount++;
    prefs.putUInt("dropped", droppedCount);
    Serial.printf("[NVS][SATURATION] File pleine (%u/%u) -> transition %s ignoree (dropped=%lu)\n",
                  qCount, activeQueueCap, evType, (unsigned long)droppedCount);
    return;
  }

  uint8_t tail = (qHead + qCount) % HARD_MAX_QUEUE;
  AlarmEvent& ev = eventQueue[tail];

  ev.seq = lastSeq + 1;
  strncpy(ev.type, evType, sizeof(ev.type) - 1);
  ev.type[sizeof(ev.type) - 1] = '\0';
  ev.tempValid = temperatureValid;
  ev.tempDeciC = currentTempDeci;
  ev.vibValid = vibrationValid;
  ev.vibIndex = currentVibIndex;
  ev.offline = (!mqtt.connected() || isLinkOffline());
  strncpy(ev.prevMac, lastMac, 64);
  ev.prevMac[64] = '\0';

  String canonical = buildCanonicalEvent(ev.seq, ev.type, ev.tempValid, ev.tempDeciC,
                                         ev.vibValid, ev.vibIndex, ev.offline, ev.prevMac);
  computeHmacSha256(canonical, ev.mac);

  // Écriture NVS validée avant incrémentation des compteurs
  saveSlotToNvs(tail);
  lastSeq = ev.seq;
  strncpy(lastMac, ev.mac, 64);
  lastMac[64] = '\0';
  qCount++;
  saveMetadataToNvs();

  Serial.printf("[LOCAL] Evenement enregistre | seq=%lu | type=%s | T=%.1f C | Vib=%ld | offline=%s\n",
                (unsigned long)ev.seq, ev.type,
                ev.tempValid ? (ev.tempDeciC / 10.0f) : -999.0f,
                (long)(ev.vibValid ? ev.vibIndex : -1),
                ev.offline ? "true" : "false");
}

void acknowledgeHeadEvent(uint32_t ackSeq, const char* ackMac) {
  if (qCount == 0) return;
  AlarmEvent& headEv = eventQueue[qHead];

  if (headEv.seq == ackSeq && strcasecmp(headEv.mac, ackMac) == 0) {
    qHead = (qHead + 1) % HARD_MAX_QUEUE;
    qCount--;
    waitingForAck = false;
    saveMetadataToNvs();
    Serial.printf("[SYNC] ACK valide -> seq=%lu retire de NVS (restant=%u)\n",
                  (unsigned long)ackSeq, qCount);
  } else {
    Serial.printf("[SYNC][WARN] ACK ignore (attendu seq=%lu, recu seq=%lu)\n",
                  (unsigned long)headEv.seq, (unsigned long)ackSeq);
  }
}

// ============================================================================
// 5. ÉCHANGES MQTT
// ============================================================================
String topicPath(const char* subtopic) {
  return String(TOPIC_BASE) + subtopic;
}

void publishTelemetry() {
  if (!mqtt.connected() || isLinkOffline()) return;

  StaticJsonDocument<256> doc;
  doc["device_id"] = DEVICE_ID;
  doc["link_session"] = currentLinkSession;
  if (temperatureValid) doc["temperature_deci_c"] = currentTempDeci;
  else doc["temperature_deci_c"] = nullptr;
  if (vibrationValid) doc["vibration_index"] = currentVibIndex;
  else doc["vibration_index"] = nullptr;
  doc["temperature_valid"] = temperatureValid;
  doc["vibration_valid"] = vibrationValid;
  doc["alarm_active"] = (temperatureAlarm || vibrationAlarm);

  char buf[256];
  serializeJson(doc, buf);
  mqtt.publish(topicPath("telemetry").c_str(), buf, false);
}

void publishHeadEvent() {
  if (!mqtt.connected() || isLinkOffline() || qCount == 0) return;

  AlarmEvent& ev = eventQueue[qHead];
  StaticJsonDocument<384> doc;
  doc["device_id"] = DEVICE_ID;
  doc["seq"] = ev.seq;
  doc["type"] = ev.type;
  if (ev.tempValid) doc["temperature_deci_c"] = ev.tempDeciC;
  else doc["temperature_deci_c"] = nullptr;
  if (ev.vibValid) doc["vibration_index"] = ev.vibIndex;
  else doc["vibration_index"] = nullptr;
  doc["offline"] = ev.offline;
  doc["prev_mac"] = ev.prevMac;
  doc["mac"] = ev.mac;

  char buf[384];
  serializeJson(doc, buf);
  if (mqtt.publish(topicPath("events").c_str(), buf, false)) {
    waitingForAck = true;
    lastEventSentMs = millis();
    Serial.printf("[SYNC] Envoi evenement seq=%lu (attente ACK)\n", (unsigned long)ev.seq);
  }
}

void publishSummary(const char* requestId) {
  if (!mqtt.connected() || isLinkOffline()) return;

  char summaryMac[65];
  String canonical = buildCanonicalSummary(requestId, lastSeq, qCount, droppedCount, lastMac);
  computeHmacSha256(canonical, summaryMac);

  StaticJsonDocument<384> doc;
  doc["device_id"] = DEVICE_ID;
  doc["request_id"] = requestId;
  doc["last_seq"] = lastSeq;
  doc["pending"] = qCount;
  doc["dropped"] = droppedCount;
  doc["last_mac"] = lastMac;
  doc["mac"] = summaryMac;

  char buf[384];
  serializeJson(doc, buf);
  mqtt.publish(topicPath("sync/summary").c_str(), buf, false);
  summaryAnswered = true;
  waitingForAck = false;
  Serial.printf("[SYNC] Resume publie | req=%s | last_seq=%lu | pending=%u | dropped=%lu\n",
                requestId, (unsigned long)lastSeq, qCount, (unsigned long)droppedCount);
}

void publishCommandResult(const char* requestId, const char* status) {
  if (!mqtt.connected() || isLinkOffline()) return;

  StaticJsonDocument<192> doc;
  doc["device_id"] = DEVICE_ID;
  doc["request_id"] = requestId;
  doc["status"] = status;

  char buf[192];
  serializeJson(doc, buf);
  mqtt.publish(topicPath("command/result").c_str(), buf, false);
}

void onMqttMessage(char* topic, byte* payload, unsigned int length) {
  StaticJsonDocument<384> doc;
  if (deserializeJson(doc, payload, length)) return;

  const char* devId = doc["device_id"] | "";
  if (strcmp(devId, DEVICE_ID) != 0) return;

  String t = String(topic);

  if (t == topicPath("sync/request")) {
    const char* reqId = doc["request_id"] | "";
    publishSummary(reqId);
  }
  else if (t == topicPath("ack")) {
    uint32_t seq = doc["seq"] | 0;
    const char* mac = doc["mac"] | "";
    acknowledgeHeadEvent(seq, mac);
  }
  else if (t == topicPath("command")) {
    const char* reqId = doc["request_id"] | "";
    const char* action = doc["action"] | "";

    if (strcmp(action, "test_led") != 0) {
      publishCommandResult(reqId, "refusee");
      Serial.printf("[CMD] Commande inconnue refusee (%s)\n", action);
      return;
    }

    if (temperatureAlarm || vibrationAlarm) {
      ledTestActive = false;
      publishCommandResult(reqId, "alerte_prioritaire");
      Serial.println("[CMD] test_led -> alerte_prioritaire");
    } else {
      ledTestActive = true;
      ledTestDeadline = millis() + LED_TEST_DURATION_MS;
      publishCommandResult(reqId, "test_lance");
      Serial.println("[CMD] test_led -> test_lance (3 s)");
    }
  }
}

// ============================================================================
// 6. PRIORITÉ LED, ACQUISITION & RÉSEAU
// ============================================================================
void updateLed() {
  const bool alarmActive = temperatureAlarm || vibrationAlarm;
  const bool testStillActive = ledTestActive &&
      (static_cast<long>(millis() - ledTestDeadline) < 0);

  if (alarmActive || !testStillActive) {
    ledTestActive = false;
  }
  digitalWrite(PIN_LED, (alarmActive || testStillActive) ? HIGH : LOW);
}

void readSensors() {
  ds18b20.requestTemperatures();
  const float measuredTemp = ds18b20.getTempCByIndex(0);

  temperatureValid = (measuredTemp != DEVICE_DISCONNECTED_C) &&
                     (measuredTemp != 85.0f) &&
                     !isnan(measuredTemp) &&
                     measuredTemp >= -55.0f &&
                     measuredTemp <= 125.0f;

  if (injectInvalidTempNextCycle) {
    temperatureValid = false;
    injectInvalidTempNextCycle = false;
    Serial.println("[MESURE] Temperature invalide simulee - etat precedent conserve");
  }

  if (temperatureValid) {
    currentTempDeci = static_cast<int32_t>(lroundf(measuredTemp * 10.0f));
    if (!temperatureAlarm && currentTempDeci >= TEMP_ON_DECI) {
      temperatureAlarm = true;
      enqueueTransition("temp_over");
    } else if (temperatureAlarm && currentTempDeci <= TEMP_OFF_DECI) {
      temperatureAlarm = false;
      enqueueTransition("temp_clear");
    }
  }

  const int raw = analogRead(PIN_VIBRATION);
  vibrationValid = (raw >= 0 && raw <= 4095);
  if (vibrationValid) {
    currentVibIndex = constrain(map(raw, 0, 4095, 0, 100), 0, 100);
    if (!vibrationAlarm && currentVibIndex >= VIB_ON_IDX) {
      vibrationAlarm = true;
      enqueueTransition("vib_over");
    } else if (vibrationAlarm && currentVibIndex <= VIB_OFF_IDX) {
      vibrationAlarm = false;
      enqueueTransition("vib_clear");
    }
  }

  updateLed();
  publishTelemetry();
}

void handleNetwork() {
  const bool offlineNow = isLinkOffline();

  if (offlineNow) {
    if (!linkWasOffline) {
      Serial.println("[LIEN] COUPURE DE LIAISON SIMULEE (GPIO 27 LOW)");
      if (mqtt.connected()) mqtt.disconnect();
      WiFi.disconnect(true);
      waitingForAck = false;
      summaryAnswered = false;
    }
    linkWasOffline = true;
    return;
  }

  if (linkWasOffline) {
    Serial.println("[LIEN] RETOUR DE LIAISON SIMULE -> reconnexion...");
    linkWasOffline = false;
  }

  unsigned long now = millis();
  if (WiFi.status() != WL_CONNECTED) {
    if (now - lastWifiAttemptMs >= WIFI_RETRY_MS) {
      lastWifiAttemptMs = now;
      Serial.println("[WiFi] Connexion a Wokwi-GUEST...");
      WiFi.mode(WIFI_STA);
      WiFi.begin(WIFI_SSID, WIFI_PASSWORD, 6);
    }
    return;
  }

  if (!mqtt.connected()) {
    if (now - lastMqttAttemptMs >= MQTT_RETRY_MS) {
      lastMqttAttemptMs = now;
      String clientId = String(DEVICE_ID) + "-" + String((uint32_t)esp_random(), HEX);
      Serial.printf("[MQTT] Tentative sur %s:%d...\n", MQTT_HOST, MQTT_PORT);
      if (mqtt.connect(clientId.c_str())) {
        sessionCounter++;
        snprintf(currentLinkSession, sizeof(currentLinkSession), "sess-%lu-%lu",
                 (unsigned long)bootCount, (unsigned long)sessionCounter);
        mqttConnectedAtMs = now;
        summaryAnswered = false;
        waitingForAck = false;

        mqtt.subscribe(topicPath("sync/request").c_str());
        mqtt.subscribe(topicPath("ack").c_str());
        mqtt.subscribe(topicPath("command").c_str());

        Serial.printf("[MQTT] Connecte | link_session=%s\n", currentLinkSession);
        publishTelemetry();
      } else {
        Serial.printf("[MQTT][ERREUR] Echec connexion, rc=%d\n", mqtt.state());
      }
    }
  } else {
    mqtt.loop();
  }
}

// ============================================================================
// 7. OUTILS DE RECETTE & VECTEURS DE TEST POUR NADIR
// ============================================================================
void printVectorsForNadir() {
  Serial.println("\n=== VECTEURS HMAC DE REFERENCE (A TRANSMETTRE A NADIR) ===");
  char mac1[65], mac2[65], sumMac[65];

  String c1 = buildCanonicalEvent(1, "temp_over", true, 800, true, 20, true, ZERO_MAC);
  computeHmacSha256(c1, mac1);
  Serial.printf("1) Evenement #1 valide (80.0 C, offline=true):\n"
                "{\"device_id\":\"moteur-01\",\"seq\":1,\"type\":\"temp_over\",\"temperature_deci_c\":800,\"vibration_index\":20,\"offline\":true,\"prev_mac\":\"%s\",\"mac\":\"%s\"}\n\n",
                ZERO_MAC, mac1);

  String c2 = buildCanonicalEvent(2, "temp_clear", true, 400, true, 20, false, mac1);
  computeHmacSha256(c2, mac2);
  Serial.printf("2) Evenement #2 chaine valide (40.0 C, offline=false):\n"
                "{\"device_id\":\"moteur-01\",\"seq\":2,\"type\":\"temp_clear\",\"temperature_deci_c\":400,\"vibration_index\":20,\"offline\":false,\"prev_mac\":\"%s\",\"mac\":\"%s\"}\n\n",
                mac1, mac2);

  Serial.printf("3) Copie modifiee Test 05 (450 au lieu de 800 -> DOIT ETRE REJETEE):\n"
                "{\"device_id\":\"moteur-01\",\"seq\":1,\"type\":\"temp_over\",\"temperature_deci_c\":450,\"vibration_index\":20,\"offline\":true,\"prev_mac\":\"%s\",\"mac\":\"%s\"}\n\n",
                ZERO_MAC, mac1);

  String cs = buildCanonicalSummary("req-test-01", 2, 0, 0, mac2);
  computeHmacSha256(cs, sumMac);
  Serial.printf("4) Resume sync/summary valide:\n"
                "{\"device_id\":\"moteur-01\",\"request_id\":\"req-test-01\",\"last_seq\":2,\"pending\":0,\"dropped\":0,\"last_mac\":\"%s\",\"mac\":\"%s\"}\n",
                mac2, sumMac);
  Serial.println("===========================================================\n");
}

void handleSerialCommands() {
  while (Serial.available() > 0) {
    String cmd = Serial.readStringUntil('\n');
    cmd.trim();

    if (cmd == "VECTORS") {
      printVectorsForNadir();
    } else if (cmd == "CAP3") {
      activeQueueCap = 3;
      Serial.println("[TEST] Capacite file reduite a 3 (Test 09 Saturation)");
    } else if (cmd == "CAP20") {
      activeQueueCap = 20;
      Serial.println("[TEST] Capacite file restauree a 20");
    } else if (cmd == "SIM_ERR") {
      injectInvalidTempNextCycle = true;
    } else if (cmd == "RESET_NVS") {
      prefs.clear();
      lastSeq = 0;
      droppedCount = 0;
      qHead = 0;
      qCount = 0;
      strncpy(lastMac, ZERO_MAC, 65);
      saveMetadataToNvs();
      Serial.println("[NVS] Memoire reinitialisee (seq=0, pending=0)");
    } else if (cmd == "status") {
      Serial.printf("[STATUS] T=%.1f C | Vib=%ld/100 | Alarme=%s | NVS pending=%u | seq=%lu | dropped=%lu\n",
                    currentTempDeci / 10.0f, (long)currentVibIndex,
                    (temperatureAlarm || vibrationAlarm) ? "ACTIVE" : "NORMALE",
                    qCount, (unsigned long)lastSeq, (unsigned long)droppedCount);
    }
  }
}

// ============================================================================
// 8. SETUP & LOOP
// ============================================================================
void setup() {
  Serial.begin(115200);
  delay(200);

  pinMode(PIN_LED, OUTPUT);
  digitalWrite(PIN_LED, LOW);
  pinMode(PIN_LINK_SWITCH, INPUT_PULLUP);

  analogReadResolution(12);
  analogSetPinAttenuation(PIN_VIBRATION, ADC_11db);

  ds18b20.begin();
  loadStateFromNvs();

#if USE_TLS
  netClient.setCACert(MQTT_ROOT_CA);
#endif
  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setBufferSize(512);
  mqtt.setKeepAlive(30);
  mqtt.setSocketTimeout(30);
  mqtt.setCallback(onMqttMessage);

  lastSampleMs = millis() - SAMPLE_INTERVAL_MS;
}

void loop() {
  unsigned long now = millis();

  handleSerialCommands();
  handleNetwork();
  updateLed();

  if (now - lastSampleMs >= SAMPLE_INTERVAL_MS) {
    lastSampleMs = now;
    readSensors();
  }

  // Vidange séquentielle de la file après réponse au sync/request (ou repli après 5 s)
  if (mqtt.connected() && !isLinkOffline() && qCount > 0) {
    if (summaryAnswered || (now - mqttConnectedAtMs >= SYNC_WAIT_FALLBACK)) {
      if (!waitingForAck || (now - lastEventSentMs >= ACK_TIMEOUT_MS)) {
        publishHeadEvent();
      }
    }
  }
}
