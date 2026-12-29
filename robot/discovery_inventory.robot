*** Settings ***
Library           transport_lab_library.py
Suite Setup       Start Local Dashboard
Suite Teardown    Stop Local Dashboard

*** Test Cases ***
Simulated Discovery Returns A Stable Complete Inventory
    ${initial}=    Get Discovery Snapshot
    Discovery Should Not Have Run    ${initial}
    ${first}=    Run Simulated Discovery
    Discovery Snapshot Should Be Complete    ${first}
    ${second}=    Run Simulated Discovery
    Repeated Discovery Should Preserve IDs    ${first}    ${second}
    Discovery Should Not Change Routing    ${first}
