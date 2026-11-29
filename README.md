# AlarmSeal — Système intelligent de surveillance et d'alerte IoT

<p align="center">
  <strong>ESP32 · IoT · MQTT · Sécurité · Surveillance en temps réel</strong>
</p>

---

## 1. Présentation du projet

**AlarmSeal** est un système de surveillance et de détection d'anomalies basé sur l'Internet des objets (IoT). Il vise à surveiller en continu des paramètres physiques, à détecter des situations anormales et à générer des événements d'alerte exploitables par une infrastructure de supervision.

Le système repose sur une carte **ESP32**, associée à différents capteurs permettant de surveiller la température et un indice de vibration.

Lorsqu'une anomalie est détectée, le dispositif déclenche une alarme locale, active un indicateur lumineux et génère un événement contenant les informations nécessaires à son exploitation.

Le projet prévoit également une architecture de communication sécurisée permettant de transmettre les événements vers un broker MQTT, avec des mécanismes de sécurité et de gestion des interruptions de communication.

## 2. Objectifs

Les principaux objectifs d'AlarmSeal sont :

- Surveiller des paramètres physiques à partir de capteurs connectés à un ESP32.
- Détecter automatiquement les dépassements de seuils.
- Éviter les déclenchements répétitifs grâce à un mécanisme d'hystérésis.
- Générer des événements structurés lors des changements d'état.
- Assurer une indication locale des anomalies par LED.
- Simuler les interruptions et les rétablissements de communication.
- Préparer la transmission des données via MQTT.
- Intégrer des mécanismes de sécurité pour garantir l'authenticité et l'intégrité des messages.

## 3. Architecture générale

L'architecture cible du projet s'organise autour de plusieurs couches complémentaires.

```text
                 COUCHE PHYSIQUE
                       |
          +------------+------------+
          |                         |
      DS18B20                 Potentiomètre
     Température          Indice de vibration
          |                         |
          +------------+------------+
                       |
                 ESP32 / Wokwi
                       |
              Acquisition des données
                       |
               Traitement embarqué
                       |
              Détection des anomalies
                       |
             Gestion de l'hystérésis
                       |
                Génération JSON
                       |
              Communication Wi-Fi
                       |
                Couche MQTT
                       |
                Broker MQTT
                       |
             Supervision / Dashboard
```

**Couche de sécurité prévue :**

- Sécurisation de la communication avec TLS.
- Authentification des échanges.
- HMAC pour la vérification de l'intégrité et de l'authenticité des messages.
- Gestion des accusés de réception (ACK).
- Conservation et retransmission des événements en cas d'interruption réseau.

Ces mécanismes sont prévus dans l'architecture cible et seront intégrés progressivement.

## 4. Matériel et environnement de simulation

Le prototype est actuellement développé et testé sur **Wokwi**, un environnement de simulation électronique.

| Composant | Rôle | Broche ESP32 |
|---|---|---|
| ESP32 | Unité de traitement principale | — |
| DS18B20 | Mesure de température | GPIO 4 |
| Potentiomètre | Simulation d'un indice de vibration | GPIO 34 |
| LED rouge | Indication locale d'alarme | GPIO 25 |
| Interrupteur | Simulation de l'état de liaison | GPIO 27 |
| Résistance 4,7 kΩ | Pull-up du DS18B20 | DQ – 3V3 |
| Résistance 220 Ω | Protection de la LED | GPIO 25 |

**Remarque :** le potentiomètre représente un indice de vibration simulé, compris entre 0 et 100. Il ne constitue pas un véritable capteur de vibration.

## 5. Fonctionnalités développées

### 5.1 Acquisition des données

L'ESP32 récupère périodiquement les mesures des composants connectés.

- Température mesurée par le DS18B20.
- Indice de vibration simulé par le potentiomètre.
- État de la liaison simulé par un interrupteur.

La période de lecture actuelle est de deux secondes.

### 5.2 Détection des anomalies

Le système compare les valeurs mesurées à des seuils prédéfinis.

| Paramètre | Seuil d'activation | Seuil de désactivation |
|---|---:|---:|
| Température | ≥ 70 °C | ≤ 65 °C |
| Vibration simulée | ≥ 70/100 | ≤ 60/100 |

### 5.3 Gestion de l'hystérésis

L'hystérésis permet d'éviter les changements répétés de l'état de l'alarme lorsque les mesures fluctuent autour d'un seuil.

Par exemple, pour la température :

- À partir de 70 °C, l'alarme devient active.
- Entre 65 °C et 70 °C, elle conserve son état précédent.
- À 65 °C ou moins, elle repasse à l'état normal.

Le même principe est appliqué à l'indice de vibration.

### 5.4 Signalisation locale

Une LED rouge indique l'état du système :

- LED allumée : au moins une alarme est active.
- LED éteinte : aucune alarme n'est active.

La commande de test `test_led` permet également de vérifier le fonctionnement de la LED.

### 5.5 Génération des événements

Lorsqu'une alarme change d'état, le programme génère un événement local.

Les transitions identifiées comprennent :

| Événement | Signification |
|---|---|
| `temp_over` | Dépassement du seuil de température |
| `temp_clear` | Retour à un état normal de température |
| `vib_over` | Dépassement du seuil de vibration |
| `vib_clear` | Retour à un état normal de vibration |

Chaque événement contient notamment un numéro local, sa cause, les mesures disponibles et l'état de la liaison simulée.

### 5.6 Simulation des interruptions de liaison

Un interrupteur connecté au GPIO 27 permet de simuler deux situations :

- Liaison disponible.
- Liaison interrompue.

Cette fonctionnalité permet de préparer les tests de résilience de la communication.

À ce stade, la détection de la coupure est locale : elle ne signifie pas encore que les événements sont conservés durablement ou retransmis automatiquement.

## 6. Environnement logiciel

| Technologie | Utilisation |
|---|---|
| ESP32 | Microcontrôleur principal |
| Arduino Framework | Développement du firmware |
| C/C++ | Programmation embarquée |
| Wokwi | Simulation du circuit électronique |
| JSON | Structuration des données |
| MQTT | Communication IoT prévue |
| TLS | Sécurisation de la communication prévue |
| HMAC-SHA256 | Vérification cryptographique prévue |
| Git / GitHub | Gestion du code source et collaboration |

## 7. Organisation du dépôt

```text
AlarmSeal/
│
├── ESP32/
│   ├── sketch.ino
│   ├── diagram.json
│   ├── libraries.txt
│   └── wokwi.toml
│
├── MQTT/
│   └── (Intégration de la communication MQTT)
│
├── Security/
│   └── (Mécanismes de sécurité)
│
├── Documentation/
│   ├── architecture.md
│   ├── tests.md
│   └── simulation_logs.txt
│
├── README.md
└── .gitignore
```

*Les répertoires MQTT, Security et Documentation peuvent être ajoutés progressivement au fur et à mesure de l'intégration des différents modules.*

## 8. État d'avancement

Le projet est développé de manière incrémentale.

| Fonctionnalité | État |
|---|---|
| Configuration ESP32 | Réalisée |
| Acquisition température | Testée |
| Simulation de vibration | Testée |
| Détection des anomalies | Testée |
| Hystérésis température | Testée partiellement |
| Hystérésis vibration | Testée partiellement |
| Gestion de la LED | Testée |
| Génération des événements locaux | Implémentée |
| Simulation de coupure de liaison | Testée |
| Publication MQTT | À intégrer |
| Communication MQTT/TLS | À intégrer |
| Authentification HMAC | À intégrer |
| File persistante des événements (NVS) | À intégrer |
| Gestion des ACK | À intégrer |
| Retransmission après reconnexion | À intégrer |
| Supervision centralisée | À intégrer |

## 9. Installation et exécution

### Simulation avec Wokwi

1. Récupérer le dépôt GitHub.
2. Ouvrir le projet ESP32 dans Wokwi.
3. Vérifier le montage électronique dans `diagram.json`.
4. Vérifier les bibliothèques nécessaires.
5. Lancer la simulation.
6. Observer les mesures et les événements dans le Serial Monitor.

### Commandes de diagnostic

Le firmware propose actuellement les commandes série suivantes :

| Commande | Fonction |
|---|---|
| `status` | Afficher l'état du système |
| `test_led` | Tester la LED pendant trois secondes, si aucune alarme n'est active |

## 10. Collaboration et gestion des versions

Le dépôt GitHub constitue le point central de collaboration entre les membres de l'équipe.

Chaque membre peut travailler sur son module tout en partageant les évolutions du projet.

### Organisation recommandée

- `main` : version stable et intégrée.
- `feature/esp32-sensors` : acquisition et traitement embarqué.
- `feature/mqtt-integration` : communication MQTT.
- `feature/security` : mécanismes de sécurité.

### Workflow de collaboration

1. Récupérer les dernières modifications avec `git pull`.
2. Développer sur sa branche.
3. Enregistrer les modifications avec `git commit`.
4. Publier la branche avec `git push`.
5. Proposer une Pull Request.
6. Valider l'intégration dans `main`.

Cette organisation permet de suivre les évolutions du système et de limiter les conflits entre les différents modules.

## 11. Perspectives d'évolution

Les prochaines étapes de développement sont :

1. Intégration de la communication MQTT dans le firmware ESP32.
2. Définition des topics et du format définitif des messages.
3. Mise en place de la communication sécurisée TLS.
4. Intégration de HMAC-SHA256.
5. Développement d'une file persistante pour conserver les événements en cas de coupure réseau.
6. Gestion des ACK et de la retransmission des événements non acquittés.
7. Intégration d'une interface de supervision.
8. Réalisation de tests d'intégration et de résilience.

---

## 12. Équipe projet

**Projet : AlarmSeal**

Projet collaboratif de développement d'un système intelligent de surveillance et d'alerte IoT.

Les différents modules sont développés et intégrés progressivement par les membres de l'équipe.

---

<p align="center">
  <strong>AlarmSeal — Monitor. Detect. Secure.</strong>
</p>
