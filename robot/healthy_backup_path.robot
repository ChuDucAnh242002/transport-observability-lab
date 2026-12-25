*** Settings ***
Library           transport_lab_library.py
Suite Setup       Start Local Dashboard
Suite Teardown    Stop Local Dashboard

*** Test Cases ***
Healthy Backup Path Switches To And Is Retained
    ${initial}=    Trigger Fiber Backhaul Degradation
    Route Should Still Be A And Collecting    ${initial}
    ${final}=    Wait For Healthy Backup Workflow
    Healthy Backup Workflow Should Be Completed    ${final}
