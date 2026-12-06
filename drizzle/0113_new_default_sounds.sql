-- New default notification sounds: everyone's sound choice goes back to the new defaults (other settings stay)
UPDATE "push_tokens" SET "prefs" = "prefs" - 'orderSound' - 'deliveredSound' - 'alertSound';
