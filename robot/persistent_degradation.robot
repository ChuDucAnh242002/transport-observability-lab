*** Settings ***
Library           transport_lab_library.py
Suite Setup       Start Local Dashboard
Suite Teardown    Stop Local Dashboard

*** Test Cases ***
Persistent Optical Degradation Opens An Advisory Incident And Recovers
    Trigger Optical Link Degradation
    Wait For Persistent Optical Incident
    Restore Optical Link And Wait For Recovery
