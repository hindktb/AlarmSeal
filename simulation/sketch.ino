/*
  ALARMSEAL - HIND
  Simulation locale ESP32 / Wokwi
  ------------------------------------------------------------
  Fonctions :
  - DS18B20 sur GPIO 4
  - Potentiometre sur GPIO 34 (indice vibration 0..100)
  - LED rouge sur GPIO 25
  - Interrupteur sur GPIO 27 : LOW = liaison de test coupee
  - Acquisition toutes les 2 secondes
  - Hysteresis temperature : alerte >= 70 C ; retour <= 65 C
  - Hysteresis vibration : alerte >= 70 ; retour <= 60
  - Mesure invalide : conserve le dernier etat d'alerte de la voie
  - Test LED non bloquant de 3 secondes (commande serie "test_led")
  - Sortie serie lisible + ligne JSON simplifiee pour integration future

  IMPORTANT :
  Cette version valide le montage et la logique locale.
  MQTT, HMAC et file persistante de 20 evenements seront integres
  avec les modules de Zakaria/Nadir et les identifiants du broker.
*/

#include <Arduino.h>
#include <OneWire.h>
#include <DallasTemperature.h>

// -------------------- Broches --------------------
static const uint8_t PIN_DS18B20 = 4;
static const uint8_t PIN_VIBRATION = 34; // ADC1, entree uniquement
static const uint8_t PIN_LED = 25;
static const uint8_t PIN_LINK_SWITCH = 27;

// -------------------- Seuils --------------------
static const float TEMP_ALARM_ON = 70.0f;
static const float TEMP_ALARM_OFF = 65.0f;
static const int VIB_ALARM_ON = 70;
static const int VIB_ALARM_OFF = 60;

static const unsigned long SAMPLE_INTERVAL_MS = 2000;
static const unsigned long LED_TEST_DURATION_MS = 3000;

// -------------------- Capteur temperature --------------------
OneWire oneWire(PIN_DS18B20);
DallasTemperature ds18b20(&oneWire);

// -------------------- Etats --------------------
bool temperatureAlarm = false;
bool vibrationAlarm = false;
bool temperatureValid = false;
bool vibrationValid = false;
bool linkWasOffline = false;

float temperatureC = NAN;
int vibrationIndex = 0;

bool ledTestActive = false;
unsigned long ledTestDeadline = 0;
unsigned long lastSample = 0;

uint32_t localTransitionNumber = 0;

// -------------------- Utilitaires --------------------
bool isLinkOffline() {
  // Interrupteur ferme vers GND = LOW = coupure de liaison simulee.
  return digitalRead(PIN_LINK_SWITCH) == LOW;
}

void updateLed() {
  const bool alarmActive = temperatureAlarm || vibrationAlarm;
  const bool testStillActive = ledTestActive &&
      (static_cast<long>(millis() - ledTestDeadline) < 0);

  if (ledTestActive && !testStillActive) {
    ledTestActive = false;
  }

  // Une alarme a toujours priorite sur le test LED.
  digitalWrite(PIN_LED, (alarmActive || testStillActive) ? HIGH : LOW);
}

void logTransition(const char* source, const char* state, float temp, int vib) {
  localTransitionNumber++;

  Serial.println();
  Serial.println(F("========== EVENEMENT LOCAL =========="));
  Serial.printf("numero_local: %lu\n", static_cast<unsigned long>(localTransitionNumber));
  Serial.printf("cause: %s\n", source);
  Serial.printf("transition: %s\n", state);
  if (isnan(temp)) {
    Serial.println(F("temperature: invalide"));
  } else {
    Serial.printf("temperature: %.1f C\n", temp);
  }
  Serial.printf("vibration: %d/100\n", vib);
  Serial.printf("liaison_simulee: %s\n", isLinkOffline() ? "COUPEE" : "DISPONIBLE");
  Serial.println(F("====================================="));
}

void updateTemperatureAlarm() {
  if (!temperatureValid) {
    Serial.println(F("[MESURE] Temperature invalide - etat precedent conserve"));
    return;
  }

  if (!temperatureAlarm && temperatureC >= TEMP_ALARM_ON) {
    temperatureAlarm = true;
    logTransition("temperature", "temp_over", temperatureC, vibrationIndex);
  } else if (temperatureAlarm && temperatureC <= TEMP_ALARM_OFF) {
    temperatureAlarm = false;
    logTransition("temperature", "temp_clear", temperatureC, vibrationIndex);
  }
}

void updateVibrationAlarm() {
  if (!vibrationValid) {
    Serial.println(F("[MESURE] Vibration invalide - etat precedent conserve"));
    return;
  }

  if (!vibrationAlarm && vibrationIndex >= VIB_ALARM_ON) {
    vibrationAlarm = true;
    logTransition("vibration", "vib_over", temperatureC, vibrationIndex);
  } else if (vibrationAlarm && vibrationIndex <= VIB_ALARM_OFF) {
    vibrationAlarm = false;
    logTransition("vibration", "vib_clear", temperatureC, vibrationIndex);
  }
}

void readSensors() {
  // DS18B20 : lecture non bloquante au niveau de l'application (cycle 2 s).
  ds18b20.requestTemperatures();
  const float measuredTemp = ds18b20.getTempCByIndex(0);

  temperatureValid = (measuredTemp != DEVICE_DISCONNECTED_C) &&
                     (measuredTemp != 85.0f) &&
                     !isnan(measuredTemp) &&
                     measuredTemp >= -55.0f &&
                     measuredTemp <= 125.0f;

  if (temperatureValid) {
    temperatureC = measuredTemp;
  }

  // ADC ESP32 : conversion en indice pedagogique de 0 a 100.
  const int raw = analogRead(PIN_VIBRATION);
  vibrationValid = (raw >= 0 && raw <= 4095);
  if (vibrationValid) {
    vibrationIndex = map(raw, 0, 4095, 0, 100);
    vibrationIndex = constrain(vibrationIndex, 0, 100);
  }

  updateTemperatureAlarm();
  updateVibrationAlarm();
  updateLed();
}

void printStatus() {
  Serial.println();
  Serial.println(F("----------- ETAT ALARMSEAL -----------"));

  if (temperatureValid) {
    Serial.printf("Temperature : %.1f C\n", temperatureC);
  } else {
    Serial.println(F("Temperature : MESURE INVALIDE"));
  }

  if (vibrationValid) {
    Serial.printf("Vibration   : %d/100\n", vibrationIndex);
  } else {
    Serial.println(F("Vibration   : MESURE INVALIDE"));
  }

  Serial.printf("Alarme temperature : %s\n", temperatureAlarm ? "ACTIVE" : "NORMALE");
  Serial.printf("Alarme vibration   : %s\n", vibrationAlarm ? "ACTIVE" : "NORMALE");
  Serial.printf("LED                 : %s\n",
                (temperatureAlarm || vibrationAlarm || ledTestActive) ? "ALLUMEE" : "ETEINTE");
  Serial.printf("Liaison simulee     : %s\n", isLinkOffline() ? "COUPEE" : "DISPONIBLE");
  Serial.println(F("--------------------------------------"));

  // JSON simplifie, utile pour preparer l'integration MQTT.
  Serial.print(F("SERIAL_JSON {\"device_id\":\"moteur-01\",\"temperature_c\":"));
  if (temperatureValid) Serial.print(temperatureC, 1);
  else Serial.print(F("null"));

  Serial.print(F(",\"vibration_index\":"));
  if (vibrationValid) Serial.print(vibrationIndex);
  else Serial.print(F("null"));

  Serial.printf(",\"temperature_valid\":%s,\"vibration_valid\":%s,\"alarm_active\":%s,\"offline\":%s}\n",
                temperatureValid ? "true" : "false",
                vibrationValid ? "true" : "false",
                (temperatureAlarm || vibrationAlarm) ? "true" : "false",
                isLinkOffline() ? "true" : "false");
}

void startLedTest() {
  if (temperatureAlarm || vibrationAlarm) {
    Serial.println(F("[COMMANDE] alerte_prioritaire - test LED non lance"));
    return;
  }

  ledTestActive = true;
  ledTestDeadline = millis() + LED_TEST_DURATION_MS;
  updateLed();
  Serial.println(F("[COMMANDE] test_led accepte - duree 3 secondes"));
}

void handleSerialCommands() {
  while (Serial.available() > 0) {
    String command = Serial.readStringUntil('\n');
    command.trim();

    if (command == "test_led") {
      startLedTest();
    } else if (command == "status") {
      printStatus();
    } else if (command.length() > 0) {
      Serial.printf("[COMMANDE] refusee : commande inconnue '%s'\n", command.c_str());
    }
  }
}

void setup() {
  Serial.begin(115200);
  delay(300);

  pinMode(PIN_LED, OUTPUT);
  digitalWrite(PIN_LED, LOW);

  pinMode(PIN_LINK_SWITCH, INPUT_PULLUP);

  analogReadResolution(12);
  analogSetPinAttenuation(PIN_VIBRATION, ADC_11db);

  ds18b20.begin();

  Serial.println();
  Serial.println(F("======================================"));
  Serial.println(F("       ALARMSEAL - SIMULATION HIND"));
  Serial.println(F("======================================"));
  Serial.println(F("ESP32 initialise."));
  Serial.println(F("Commandes moniteur serie : test_led | status"));
  Serial.println(F("Interrupteur : LOW = coupure de liaison simulee"));
  Serial.println(F("Acquisition : toutes les 2 secondes"));
  Serial.println();

  lastSample = millis() - SAMPLE_INTERVAL_MS;
}

void loop() {
  handleSerialCommands();

  const bool offlineNow = isLinkOffline();
  if (offlineNow != linkWasOffline) {
    linkWasOffline = offlineNow;
    Serial.printf("[LIEN] %s\n", offlineNow ? "COUPURE DE LIAISON SIMULEE" : "RETOUR DE LIAISON SIMULE");
  }

  if (millis() - lastSample >= SAMPLE_INTERVAL_MS) {
    lastSample = millis();
    readSensors();
    printStatus();
  }

  updateLed();
  delay(5);
}
