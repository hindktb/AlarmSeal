#ifndef SECRETS_H
#define SECRETS_H

// Wi-Fi intégré de Wokwi
#define WIFI_SSID     "Wokwi-GUEST"
#define WIFI_PASSWORD ""

// Broker MQTT public joignable directement depuis Wokwi-GUEST
#define MQTT_HOST     "broker.hivemq.com"
#define MQTT_PORT     1883
#define MQTT_USER     ""
#define MQTT_PASS     ""

// Clé HMAC-SHA-256 partagée avec Nadir
#define HMAC_SECRET   "AlarmSeal_Grp03_ESI_2026"

#endif
