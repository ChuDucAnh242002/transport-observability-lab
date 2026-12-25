*** Settings ***
Library           transport_lab_library.py
Suite Setup       Start Dashboard With Ineligible Backup
Suite Teardown    Stop Local Dashboard

*** Test Cases ***
Service Policy Rejects Link Healthy Backup
    ${initial}=    Trigger Fiber Backhaul Degradation
    Route Should Still Be A And Collecting    ${initial}
    Wait Until Service Policy Blocks Backup
    Route Should Remain Blocked For Further Samples
